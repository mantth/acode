import { z } from "zod";
import type {
  InteractiveUIPlacement,
  InteractiveUIRequest,
  InteractiveUIResponse,
  ToolDefinition,
  ToolExecutionContext,
  ToolExecutionResult,
} from "../../core/types.js";
import type { AgentPlugin, PluginAPI } from "../types.js";

/**
 * Interactive Generative UI plugin (`interactive-ui`).
 *
 * Exposes the `render_ui` tool so the model can render rich, self-contained HTML/CSS/SVG/JS
 * widgets inline in the GUI transcript (or expanded into a modal panel). Supports both:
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
    .describe(
      "Self-contained HTML fragment or full HTML document with inline <style>, <svg>/<canvas>, " +
        "and inline <script>. External <script src> URLs are blocked by CSP, so write all logic " +
        "inline. Theme CSS variables (--bg-canvas, --bg-surface, --bg-subtle, --text-primary, " +
        "--text-secondary, --text-muted, --border-subtle, --accent, --accent-ink, --success, " +
        "--warning, --danger, --font-sans, --font-mono) are pre-injected and stay in sync with " +
        "light/dark mode. Use window.acodeUI.sendPrompt(text) to send follow-up prompts, or " +
        "window.acodeUI.submit(data, text?) / window.acodeUI.cancel() when wait_for_response is true.",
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

function buildRequest(args: RenderUIArgs, ctx: ToolExecutionContext): InteractiveUIRequest {
  const placement: InteractiveUIPlacement = args.placement ?? "inline";
  return {
    sessionId: ctx.sessionId,
    workspaceId: ctx.workspaceId,
    title: args.title.trim(),
    html: args.html,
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
): ToolExecutionResult {
  if (!request.waitForResponse) {
    return {
      content: `Rendered interactive UI "${request.title}" (${request.placement}).`,
      details: {
        rendered: true,
        title: request.title,
        placement: request.placement,
        waitForResponse: false,
      },
    };
  }

  if (response.cancelled) {
    return {
      content:
        `The user dismissed the interactive UI "${request.title}" without submitting. ` +
        "Do not re-open the same widget unless asked; continue with your best judgment or ask in text.",
      details: {
        cancelled: true,
        title: request.title,
        waitForResponse: true,
      },
    };
  }

  const text = response.text?.trim() ?? "";
  const hasData = response.data !== undefined;

  if (!text && !hasData) {
    return {
      content: `User submitted an empty response from interactive UI "${request.title}".`,
      details: {
        cancelled: false,
        title: request.title,
        waitForResponse: true,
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
    details: {
      cancelled: false,
      title: request.title,
      waitForResponse: true,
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
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: InteractiveUIResponse | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish({ cancelled: true });
    if (signal.aborted) {
      resolve({ cancelled: true });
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
        "or custom multi-field input forms. Write all CSS/JS inline (external scripts are blocked " +
        "by CSP) and use the pre-injected theme CSS variables (--bg-canvas, --bg-surface, " +
        "--text-primary, --accent, etc.) so light and dark themes look native. Inside scripts, " +
        "window.acodeUI.sendPrompt(text) sends a follow-up prompt; when wait_for_response is true, " +
        "the turn pauses until the user calls window.acodeUI.submit(data, text?) or cancels.",
    parameters: RenderUIParams,
    async execute(args: Record<string, unknown>, ctx: ToolExecutionContext) {
      const parsed = RenderUIParams.parse(args);
      if (parsed.html.length > maxHtmlChars) {
        return {
          content: `Interactive UI HTML exceeds the maximum allowed size (${parsed.html.length} > ${maxHtmlChars} chars). Please simplify the markup.`,
          isError: true,
        };
      }

      const handler = ctx.requestInteractiveUI;
      if (!handler) {
        return {
          content: INTERACTIVE_UI_UNAVAILABLE_MESSAGE,
          isError: true,
          details: { unavailable: true },
        };
      }

      const request = buildRequest(parsed, ctx);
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

      return formatInteractiveResponse(request, response);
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
