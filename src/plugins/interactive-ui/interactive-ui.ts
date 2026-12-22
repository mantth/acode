import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import type {
  InteractiveUIPlacement,
  InteractiveUIRequest,
  InteractiveUIResponse,
  ToolDefinition,
  ToolExecutionContext,
  ToolExecutionResult,
} from "../../core/types.js";
import { inspectScopedPath, resolveScopedPath } from "../../core/workspace.js";
import type { AgentPlugin, PluginAPI } from "../types.js";

/**
 * Interactive Generative UI plugin (`interactive-ui`).
 *
 * Exposes the `render_ui` tool so the model can render rich, self-contained HTML/CSS/SVG/JS
 * widgets inline in the GUI transcript (or expanded into a modal panel). Supports:
 * - inline `html` for short, self-contained widgets (< ~150 lines)
 * - file-backed `file_path` for complex or iteratively edited UIs built with `write`/`edit`,
 *   with automatic inlining of local relative `<link rel="stylesheet">` and `<script src>` assets
 * - non-blocking visualization/interactive widgets (clicking buttons can send follow-up prompts
 *   via `window.acodeUI.sendPrompt(text)`)
 * - blocking interactive forms/pickers (`wait_for_response: true`), which pause the current
 *   tool call until the user submits structured data via `window.acodeUI.submit(data, text?)`
 *   or dismisses the widget.
 *
 * Non-GUI environments (TUI, headless, sub-agent, eval) provide no interactive UI handler and
 * receive a clear degradation message telling the model to reply in plain Markdown instead.
 */

export interface InteractiveUIPluginOptions {
  /** Maximum HTML payload size in characters (default 200_000, hard cap 500_000). */
  maxHtmlChars?: number;
  /** Optional custom description for the `render_ui` tool. */
  description?: string;
}

export const INTERACTIVE_UI_TOOL_NAME = "render_ui";
const DEFAULT_MAX_HTML_CHARS = 200_000;
const HARD_MAX_HTML_CHARS = 500_000;
const MAX_INLINED_ASSETS = 24;
const MIN_WIDGET_HEIGHT = 120;
const MAX_WIDGET_HEIGHT = 900;

export const INTERACTIVE_UI_UNAVAILABLE_MESSAGE =
  "No interactive GUI is available in this run (TUI, headless, sub-agent, or non-GUI frontend). " +
  "Do not retry render_ui; instead present the explanation, diagram, or options directly in " +
  "plain text or Markdown.";

const RenderUIParams = z.object({
  title: z
    .string()
    .trim()
    .min(1, "title cannot be blank")
    .max(120, "title must be at most 120 characters")
    .describe("Short title shown in the widget header bar."),
  html: z
    .string()
    .trim()
    .min(1, "html cannot be blank")
    .max(HARD_MAX_HTML_CHARS, `html must be at most ${HARD_MAX_HTML_CHARS} characters`)
    .optional()
    .describe(
      "Inline self-contained HTML fragment or full HTML document with inline <style>, <svg>/<canvas>, " +
        "and inline <script>. Use for short widgets (< ~150 lines). For complex or multi-step UIs, " +
        "prefer writing files with write/edit and passing file_path instead so you never hit output " +
        "token truncation. External <script src> URLs are blocked by CSP. Theme CSS variables " +
        "(--bg-canvas, --bg-surface, --bg-subtle, --text-primary, --text-secondary, --text-muted, " +
        "--border-subtle, --accent, --accent-ink, --success, --warning, --danger, --font-sans, " +
        "--font-mono) are pre-injected and stay in sync with light/dark mode. Use " +
        "window.acodeUI.sendPrompt(text) to send follow-up prompts, or " +
        "window.acodeUI.submit(data, text?) / window.acodeUI.cancel() when wait_for_response is true.",
    ),
  file_path: z
    .string()
    .trim()
    .min(1, "file_path cannot be blank")
    .optional()
    .describe(
      "Path to an HTML file inside the workspace (or session scratch directory) to render instead of " +
        "passing inline html. Recommended for complex, large, or iteratively refined UIs: build the " +
        "HTML (and optional sibling .css / .js files) incrementally using write/edit, then pass the " +
        'HTML path here. Local relative <link rel="stylesheet" href="..."> and <script src="..."> ' +
        "references are automatically inlined into the sandboxed widget.",
    ),
  description: z
    .string()
    .trim()
    .max(400)
    .optional()
    .describe("Optional short subtitle or usage hint displayed under the widget title."),
  placement: z
    .enum(["inline", "panel"])
    .optional()
    .describe(
      'Preferred display placement: "inline" (default, embedded directly in chat) or "panel" ' +
        "(embedded in chat and auto-expanded into an enlarged modal view).",
    ),
  height: z
    .number()
    .int()
    .min(MIN_WIDGET_HEIGHT)
    .max(MAX_WIDGET_HEIGHT)
    .optional()
    .describe(
      `Optional initial height in pixels (${MIN_WIDGET_HEIGHT}-${MAX_WIDGET_HEIGHT}). Inline widgets also auto-resize to fit their content.`,
    ),
  wait_for_response: z
    .boolean()
    .optional()
    .describe(
      "When true, pauses this tool call until the user submits data via " +
        "window.acodeUI.submit(data, text?) or cancels. Default false (non-blocking display).",
    ),
  submit_hint: z
    .string()
    .trim()
    .max(240)
    .optional()
    .describe("Optional short prompt shown in the footer bar while wait_for_response is true."),
});

export type RenderUIArgs = z.infer<typeof RenderUIParams>;

export interface LoadInteractiveUIFileOptions {
  workspaceRoot: string;
  extraAllowedRoots?: string[];
  allowOutsideWorkspace?: boolean;
  maxHtmlChars?: number;
}

export interface LoadedInteractiveUIFile {
  resolvedPath: string;
  html: string;
  inlinedAssets: string[];
  skippedAssets: string[];
}

function isExternalOrSpecialUri(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return true;
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
}

function extractHtmlAttribute(attrs: string, name: string): string | undefined {
  const pattern = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`,
    "i",
  );
  const match = pattern.exec(attrs);
  if (!match) return undefined;
  return match[1] ?? match[2] ?? match[3];
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function resolveAllowedFile(targetPath: string, options: LoadInteractiveUIFileOptions): string {
  const extraRoots = (options.extraAllowedRoots ?? []).filter((r) => r.trim().length > 0);
  if (options.allowOutsideWorkspace) {
    return inspectScopedPath(targetPath, options.workspaceRoot, extraRoots).realPath;
  }
  return resolveScopedPath(targetPath, options.workspaceRoot, extraRoots);
}

/**
 * Loads an interactive UI HTML file from within the allowed workspace/scratch roots and
 * automatically inlines local relative `<link rel="stylesheet" href="...">` and
 * `<script src="..."></script>` assets so they execute cleanly inside the CSP-sandboxed iframe.
 */
export function loadInteractiveUIHtmlFromFile(
  filePath: string,
  options: LoadInteractiveUIFileOptions,
): LoadedInteractiveUIFile {
  const maxHtmlChars = Math.max(
    1_000,
    Math.min(options.maxHtmlChars ?? DEFAULT_MAX_HTML_CHARS, HARD_MAX_HTML_CHARS),
  );
  const resolvedPath = resolveAllowedFile(filePath, options);
  const stat = statSync(resolvedPath);
  if (!stat.isFile()) {
    throw new Error(`Interactive UI file_path is not a regular file: ${filePath}`);
  }
  if (stat.size > maxHtmlChars * 4) {
    throw new Error(
      `Interactive UI file "${filePath}" is too large (${stat.size} bytes; max ${maxHtmlChars} chars).`,
    );
  }

  let html = readFileSync(resolvedPath, "utf8");
  const baseDir = dirname(resolvedPath);
  const inlinedAssets: string[] = [];
  const skippedAssets: string[] = [];
  let inlinedCount = 0;

  const readLocalAsset = (rawRef: string): string | null => {
    if (inlinedCount >= MAX_INLINED_ASSETS) {
      skippedAssets.push(rawRef);
      return null;
    }
    const cleanRef = rawRef.split(/[?#]/)[0]?.trim() ?? "";
    if (!cleanRef || isExternalOrSpecialUri(cleanRef)) return null;
    try {
      const candidate = resolve(baseDir, cleanRef);
      const assetPath = resolveAllowedFile(candidate, options);
      const assetStat = statSync(assetPath);
      if (!assetStat.isFile() || assetStat.size > maxHtmlChars * 4) {
        skippedAssets.push(rawRef);
        return null;
      }
      const content = readFileSync(assetPath, "utf8");
      inlinedCount++;
      inlinedAssets.push(rawRef);
      return content;
    } catch {
      skippedAssets.push(rawRef);
      return null;
    }
  };

  // Inline local <link rel="stylesheet" href="...">
  html = html.replace(/<link\b([^>]*?)\/?>/gi, (fullMatch, attrs: string) => {
    const rel = extractHtmlAttribute(attrs, "rel")?.toLowerCase() ?? "";
    if (!rel.split(/\s+/).includes("stylesheet")) return fullMatch;
    const href = extractHtmlAttribute(attrs, "href");
    if (!href || isExternalOrSpecialUri(href)) return fullMatch;
    const css = readLocalAsset(href);
    if (css === null) return fullMatch;
    const safeCss = css.replace(/<\/style/gi, "<\\/style");
    return `<style data-inlined-src="${escapeHtmlAttr(href)}">\n${safeCss}\n</style>`;
  });

  // Inline local <script src="..."></script>
  html = html.replace(
    /<script\b([^>]*?)>([\s\S]*?)<\/script>/gi,
    (fullMatch, attrs: string, body: string) => {
      if (body.trim().length > 0) return fullMatch;
      const src = extractHtmlAttribute(attrs, "src");
      if (!src || isExternalOrSpecialUri(src)) return fullMatch;
      const js = readLocalAsset(src);
      if (js === null) return fullMatch;
      const typeAttr = extractHtmlAttribute(attrs, "type");
      const typePart = typeAttr ? ` type="${escapeHtmlAttr(typeAttr)}"` : "";
      const safeJs = js.replace(/<\/script/gi, "<\\/script");
      return `<script${typePart} data-inlined-src="${escapeHtmlAttr(src)}">\n${safeJs}\n</script>`;
    },
  );

  return {
    resolvedPath,
    html,
    inlinedAssets,
    skippedAssets,
  };
}

function persistWidgetSnapshot(scratchDir: string, html: string): string | undefined {
  if (!scratchDir.trim()) return undefined;
  try {
    const dir = join(scratchDir, "interactive-ui");
    mkdirSync(dir, { recursive: true });
    const snapshotPath = join(dir, `${randomUUID()}.html`);
    writeFileSync(snapshotPath, html, "utf8");
    return snapshotPath;
  } catch {
    return undefined;
  }
}

function buildRequest(
  args: RenderUIArgs,
  html: string,
  ctx: ToolExecutionContext,
): InteractiveUIRequest {
  const placement: InteractiveUIPlacement = args.placement ?? "inline";
  return {
    sessionId: ctx.sessionId,
    workspaceId: ctx.workspaceId,
    title: args.title.trim(),
    html,
    placement,
    waitForResponse: args.wait_for_response === true,
    ...(args.description ? { description: args.description.trim() } : {}),
    ...(args.height !== undefined ? { height: args.height } : {}),
    ...(args.submit_hint ? { submitHint: args.submit_hint.trim() } : {}),
  };
}

function formatInteractiveResponse(
  request: InteractiveUIRequest,
  response: InteractiveUIResponse,
  extra?: {
    artifactPath?: string;
    filePath?: string;
    inlinedAssets?: string[];
    skippedAssets?: string[];
  },
): ToolExecutionResult {
  const assetNotes: string[] = [];
  if (extra?.filePath) {
    assetNotes.push(`Source file: ${extra.filePath}`);
  }
  if (extra?.inlinedAssets && extra.inlinedAssets.length > 0) {
    assetNotes.push(`Inlined local assets: ${extra.inlinedAssets.join(", ")}`);
  }
  if (extra?.skippedAssets && extra.skippedAssets.length > 0) {
    assetNotes.push(
      `Warning: skipped missing/out-of-scope local asset(s): ${extra.skippedAssets.join(", ")}`,
    );
  }
  const artifactField = extra?.artifactPath ? { artifactPath: extra.artifactPath } : {};

  if (!request.waitForResponse) {
    const lines = [`Rendered interactive UI "${request.title}" (${request.placement}).`];
    lines.push(...assetNotes);
    return {
      content: lines.join("\n"),
      ...artifactField,
      details: {
        rendered: true,
        title: request.title,
        placement: request.placement,
        waitForResponse: false,
        ...(extra?.filePath ? { filePath: extra.filePath } : {}),
        ...(extra?.inlinedAssets?.length ? { inlinedAssets: extra.inlinedAssets } : {}),
        ...(extra?.skippedAssets?.length ? { skippedAssets: extra.skippedAssets } : {}),
      },
    };
  }

  if (response.cancelled) {
    return {
      content:
        `The user dismissed the interactive UI "${request.title}" without submitting. ` +
        "Do not re-open the same widget unless asked; continue with your best judgment or ask in text.",
      ...artifactField,
      details: {
        cancelled: true,
        title: request.title,
        waitForResponse: true,
        ...(extra?.filePath ? { filePath: extra.filePath } : {}),
      },
    };
  }

  const text = response.text?.trim() ?? "";
  const hasData = response.data !== undefined;

  if (!text && !hasData) {
    return {
      content: `User submitted an empty response from interactive UI "${request.title}".`,
      ...artifactField,
      details: {
        cancelled: false,
        title: request.title,
        waitForResponse: true,
        ...(extra?.filePath ? { filePath: extra.filePath } : {}),
      },
    };
  }

  const lines: string[] = [`User submitted interactive UI "${request.title}".`];
  if (text) {
    lines.push(`Summary: ${text}`);
  }
  if (hasData) {
    let serialized: string;
    try {
      serialized = JSON.stringify(response.data, null, 2);
    } catch {
      serialized = String(response.data);
    }
    lines.push(`Data:\n${serialized}`);
  }

  return {
    content: lines.join("\n"),
    ...artifactField,
    details: {
      cancelled: false,
      title: request.title,
      waitForResponse: true,
      ...(extra?.filePath ? { filePath: extra.filePath } : {}),
      ...(text ? { text } : {}),
      ...(hasData ? { data: response.data } : {}),
    },
  };
}

/** Races the frontend UI response against tool cancellation so a timed-out call never leaks. */
function awaitInteractiveUI(
  handler: (req: InteractiveUIRequest) => Promise<InteractiveUIResponse | null>,
  request: InteractiveUIRequest,
  signal: AbortSignal,
): Promise<InteractiveUIResponse | null> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (value: InteractiveUIResponse | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolvePromise(value);
    };
    const onAbort = () => finish({ cancelled: true });
    if (signal.aborted) {
      resolvePromise({ cancelled: true });
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    void Promise.resolve(handler(request))
      .then((value) => finish(value))
      .catch(() => finish(null));
  });
}

/**
 * Builds the `render_ui` tool definition.
 *
 * Registered when the `interactive-ui` plugin is enabled; degrades cleanly when no GUI
 * interactive UI handler is attached.
 */
export function createInteractiveUITool(options: InteractiveUIPluginOptions = {}): ToolDefinition {
  const maxHtmlChars = Math.max(
    1_000,
    Math.min(options.maxHtmlChars ?? DEFAULT_MAX_HTML_CHARS, HARD_MAX_HTML_CHARS),
  );

  return {
    name: INTERACTIVE_UI_TOOL_NAME,
    // Category "read": renders in an isolated sandboxed iframe with no filesystem or process
    // side effects, so it should not trigger an extra approval prompt before showing UI.
    category: "read",
    group: "interaction",
    parallelSafe: false,
    description:
      options.description ??
      "Render a self-contained interactive HTML/CSS/SVG/JS widget directly inside the GUI chat. " +
        "Great for interactive diagrams, charts, calculators, visual explanations, live previews, " +
        "or custom multi-field input forms. For short widgets (< ~150 lines), pass inline `html`. " +
        "For complex, large, or iteratively edited UIs, write the HTML (and optional sibling .css/.js " +
        "files) to the workspace using `write`/`edit` across steps and pass `file_path` instead — " +
        'local relative <link rel="stylesheet"> and <script src> assets are automatically inlined, ' +
        "avoiding output token truncation. External URLs are blocked by CSP. Use the pre-injected " +
        "theme CSS variables (--bg-canvas, --bg-surface, --text-primary, --accent, etc.) so light " +
        "and dark themes look native. Inside scripts, window.acodeUI.sendPrompt(text) sends a " +
        "follow-up prompt; when wait_for_response is true, the turn pauses until the user calls " +
        "window.acodeUI.submit(data, text?) or cancels.",
    parameters: RenderUIParams,
    async execute(args: Record<string, unknown>, ctx: ToolExecutionContext) {
      const parsed = RenderUIParams.parse(args);
      const hasInlineHtml = Boolean(parsed.html);
      const hasFilePath = Boolean(parsed.file_path);

      if (!hasInlineHtml && !hasFilePath) {
        return {
          content:
            'Missing UI content: provide either inline "html" (for short widgets) or "file_path" ' +
            "(pointing to a workspace/scratch HTML file created with write/edit).",
          isError: true,
        };
      }
      if (hasInlineHtml && hasFilePath) {
        return {
          content:
            'Provide either inline "html" or "file_path", not both. For complex UIs, prefer "file_path".',
          isError: true,
        };
      }

      let resolvedHtml: string;
      let snapshotPath: string | undefined;
      let inlinedAssets: string[] | undefined;
      let skippedAssets: string[] | undefined;

      if (parsed.file_path) {
        try {
          const loaded = loadInteractiveUIHtmlFromFile(parsed.file_path, {
            workspaceRoot: ctx.workspaceRoot,
            extraAllowedRoots: ctx.scratchDir ? [ctx.scratchDir] : [],
            allowOutsideWorkspace: ctx.allowOutsideWorkspace,
            maxHtmlChars,
          });
          resolvedHtml = loaded.html;
          inlinedAssets = loaded.inlinedAssets;
          skippedAssets = loaded.skippedAssets;
          if (!resolvedHtml.trim()) {
            return {
              content: `Interactive UI file "${parsed.file_path}" is empty.`,
              isError: true,
            };
          }
          if (resolvedHtml.length > maxHtmlChars) {
            return {
              content: `Interactive UI HTML loaded from "${parsed.file_path}" exceeds the maximum allowed size (${resolvedHtml.length} > ${maxHtmlChars} chars). Please simplify the markup or split assets.`,
              isError: true,
            };
          }
          snapshotPath = persistWidgetSnapshot(ctx.scratchDir, resolvedHtml);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            content: `Failed to load interactive UI from file_path "${parsed.file_path}": ${message}`,
            isError: true,
          };
        }
      } else {
        resolvedHtml = parsed.html ?? "";
        if (resolvedHtml.length > maxHtmlChars) {
          return {
            content: `Interactive UI HTML exceeds the maximum allowed size (${resolvedHtml.length} > ${maxHtmlChars} chars). Please simplify the markup or write to a workspace file and pass file_path.`,
            isError: true,
          };
        }
      }

      const handler = ctx.requestInteractiveUI;
      if (!handler) {
        return {
          content: INTERACTIVE_UI_UNAVAILABLE_MESSAGE,
          isError: true,
          details: { unavailable: true },
        };
      }

      const request = buildRequest(parsed, resolvedHtml, ctx);
      ctx.emitUpdate?.(
        request.waitForResponse
          ? `Waiting for input in interactive UI: ${request.title}`
          : `Rendering interactive UI: ${request.title}`,
      );

      const response = await awaitInteractiveUI(handler, request, ctx.signal);
      if (!response) {
        return {
          content: INTERACTIVE_UI_UNAVAILABLE_MESSAGE,
          isError: true,
          details: { unavailable: true },
        };
      }

      return formatInteractiveResponse(request, response, {
        artifactPath: snapshotPath,
        filePath: parsed.file_path,
        inlinedAssets,
        skippedAssets,
      });
    },
  };
}

/**
 * Optional `interactive-ui` plugin — enable via `plugins: ["interactive-ui"]` in config.json,
 * `--plugin interactive-ui`, or the GUI Settings -> Plugins tab.
 */
export function createInteractiveUIPlugin(options: InteractiveUIPluginOptions = {}): AgentPlugin {
  return {
    name: "interactive-ui",
    version: "0.1.0",
    description:
      "Adds the render_ui tool so the model can render interactive HTML/SVG/JS widgets inline in the GUI transcript with optional response submission",
    setup(api: PluginAPI) {
      api.registerTool(createInteractiveUITool(options));
    },
  };
}

export const interactiveUIPlugin: AgentPlugin = createInteractiveUIPlugin();
