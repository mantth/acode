import { z } from "zod";
import type {
  ToolDefinition,
  ToolExecutionContext,
  ToolExecutionResult,
  UserQuestionOption,
  UserQuestionRequest,
  UserQuestionResponse,
} from "../../core/types.js";
import type { AgentPlugin, PluginAPI } from "../types.js";

/**
 * Interactive question plugin (`ask_question`).
 *
 * The model asks the user a question mid-turn instead of guessing. The tool blocks the
 * current tool call while the attached frontend renders the question with up to
 * `maxOptions` recommended answers plus a free-form input, then returns the answer as a
 * normal tool result. This is the "ask, don't assume" primitive: it prevents wasted
 * turns and destructive guesses when the intent is genuinely ambiguous.
 *
 * Frontends own the rendering: TUI renders numbered options on the terminal, the GUI
 * renders an inline question card. Headless runs (sub-agents, eval, ACP without a
 * question channel) resolve to `null`, and the tool degrades to a text answer telling
 * the model to ask in prose instead of blocking.
 */

export interface AskQuestionPluginOptions {
  /** Maximum number of recommended options accepted per question (default 8, hard cap 12). */
  maxOptions?: number;
  /** Tool description override (appended with option-limit guidance). */
  description?: string;
}

const DEFAULT_MAX_OPTIONS = 8;
const HARD_MAX_OPTIONS = 12;

const AskQuestionParams = z.object({
  question: z
    .string()
    .trim()
    .min(1, "question cannot be blank")
    .max(2000, "question must be at most 2000 characters")
    .describe(
      "The question to ask the user. Ask exactly one thing, phrased so it can be answered " +
        "in one short sentence or by picking an option.",
    ),
  header: z
    .string()
    .trim()
    .max(80)
    .optional()
    .describe('Short headline shown above the question (e.g. "Deployment target").'),
  options: z
    .array(
      z.object({
        label: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe("Short button label the user can pick (2-6 words)."),
        value: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe("Machine-readable value returned to you; defaults to the label."),
        description: z
          .string()
          .trim()
          .max(400)
          .optional()
          .describe("Optional one-line explanation of the trade-off this option implies."),
      }),
    )
    .max(HARD_MAX_OPTIONS)
    .optional()
    .describe(
      "Recommended answers, best first. Keep them mutually exclusive and concrete so the " +
        "user can answer with one click instead of typing.",
    ),
  allow_freeform: z
    .boolean()
    .optional()
    .describe(
      "Whether the user may type an answer not in `options` (default true). Set false only " +
        "when the answer must be one of the options.",
    ),
  placeholder: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe("Optional placeholder text for the free-form input."),
});

export type AskQuestionArgs = z.infer<typeof AskQuestionParams>;

/** Built-in degradation hint used when no frontend can prompt the user. */
export const ASK_QUESTION_UNAVAILABLE_MESSAGE =
  "No interactive question UI is available in this run (headless, sub-agent, or non-interactive " +
  "frontend). Do not retry ask_question; instead ask the question directly in your reply text " +
  "and stop so the user can answer in a follow-up turn.";

function normalizeOptions(args: AskQuestionArgs, maxOptions: number): UserQuestionOption[] {
  const raw = args.options ?? [];
  const limit = Math.max(1, Math.min(maxOptions, HARD_MAX_OPTIONS));
  const seenValues = new Set<string>();
  const seenLabels = new Set<string>();
  const options: UserQuestionOption[] = [];
  for (const option of raw) {
    if (options.length >= limit) break;
    const label = option.label.trim();
    const value = (option.value ?? option.label).trim();
    const labelKey = label.toLowerCase();
    if (!value || seenValues.has(value) || seenLabels.has(labelKey)) continue;
    seenValues.add(value);
    seenLabels.add(labelKey);
    options.push({
      value,
      label,
      ...(option.description ? { description: option.description.trim() } : {}),
    });
  }
  return options;
}

function buildRequest(
  args: AskQuestionArgs,
  ctx: ToolExecutionContext,
  maxOptions: number,
): UserQuestionRequest {
  const options = normalizeOptions(args, maxOptions);
  return {
    sessionId: ctx.sessionId,
    workspaceId: ctx.workspaceId,
    question: args.question.trim(),
    options,
    // A question with no options is free-form by nature.
    allowFreeform: options.length === 0 ? true : (args.allow_freeform ?? true),
    ...(args.header ? { header: args.header.trim() } : {}),
    ...(args.placeholder ? { placeholder: args.placeholder.trim() } : {}),
  };
}

function formatAnswer(
  response: UserQuestionResponse,
  options: UserQuestionOption[],
): ToolExecutionResult {
  if (response.cancelled) {
    return {
      content:
        "The user dismissed the question without answering. Do not ask the same question " +
        "again; either proceed with your best assumption (state it explicitly) or continue " +
        "with the information you already have.",
      details: { cancelled: true, selected: [], text: "" },
    };
  }

  const selected = response.selected ?? [];
  const freeText = response.text?.trim() ?? "";
  const labels = selected.map((value) => {
    const match = options.find((option) => option.value === value);
    return match ? match.label : value;
  });

  if (labels.length === 0 && !freeText) {
    return {
      content:
        "The user submitted an empty answer. Ask a narrower question or proceed with your " +
        "best assumption and state it explicitly.",
      details: { cancelled: false, selected: [], text: "" },
    };
  }

  const parts = [`User answered: ${freeText || labels.join(", ")}`];
  if (labels.length > 0) {
    parts.push(`Selected option(s): ${labels.join(", ")}`);
  }
  if (freeText && labels.length > 0) {
    parts.push(`Free-form note: ${freeText}`);
  }
  return {
    content: parts.join("\n"),
    details: { cancelled: false, selected, text: freeText },
  };
}

/** Races the frontend answer against tool cancellation so a timed-out call never leaks. */
function awaitAnswer(
  handler: (req: UserQuestionRequest) => Promise<UserQuestionResponse | null>,
  request: UserQuestionRequest,
  signal: AbortSignal,
): Promise<UserQuestionResponse | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: UserQuestionResponse | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish({ selected: [], cancelled: true });
    if (signal.aborted) {
      resolve({ selected: [], cancelled: true });
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    void Promise.resolve(handler(request))
      .then((value) => finish(value))
      .catch(() => finish(null));
  });
}

/**
 * Builds the `ask_question` tool definition.
 *
 * Registered when the plugin is enabled; the tool itself stays inert (returns a
 * degradation message) whenever the frontend provides no question channel.
 */
export function createAskQuestionTool(options: AskQuestionPluginOptions = {}): ToolDefinition {
  const maxOptions = Math.max(
    1,
    Math.min(options.maxOptions ?? DEFAULT_MAX_OPTIONS, HARD_MAX_OPTIONS),
  );
  return {
    name: "ask_question",
    // Category "read": the tool has no filesystem or process side effects, so it must
    // never be gated behind an approval prompt (which would ask the user twice).
    category: "read",
    group: "interaction",
    parallelSafe: false,
    description:
      options.description ??
      "Ask the user a question and wait for their answer. Provide 1-8 recommended options " +
        "(best first) so the user can answer with a single click, and let them type a custom " +
        "answer when none fits. Use this instead of guessing when intent is ambiguous, before " +
        "destructive or irreversible actions, or when required details (paths, names, " +
        "credentials, deployment targets) are missing. Never use it to ask for permission to " +
        "run a tool — the permission system already handles that.",
    parameters: AskQuestionParams,
    async execute(args: Record<string, unknown>, ctx: ToolExecutionContext) {
      const parsed = AskQuestionParams.parse(args);
      const handler = ctx.requestUserQuestion;
      if (!handler) {
        return {
          content: ASK_QUESTION_UNAVAILABLE_MESSAGE,
          isError: true,
          details: { unavailable: true },
        };
      }

      const request = buildRequest(parsed, ctx, maxOptions);
      ctx.emitUpdate?.(
        request.header ? `${request.header}: ${request.question}` : request.question,
      );

      const answer = await awaitAnswer(handler, request, ctx.signal);
      if (!answer) {
        return {
          content: ASK_QUESTION_UNAVAILABLE_MESSAGE,
          isError: true,
          details: { unavailable: true },
        };
      }

      return formatAnswer(answer, request.options);
    },
  };
}

/**
 * Optional `ask-question` plugin — enable via `plugins: ["ask-question"]` in config.json
 * or `--plugin ask-question`.
 */
export function createAskQuestionPlugin(options: AskQuestionPluginOptions = {}): AgentPlugin {
  return {
    name: "ask-question",
    version: "0.1.0",
    description:
      "Adds an ask_question tool so the model can ask the user directly: recommended options for one-click answers plus a free-form input for anything the options miss",
    setup(api: PluginAPI) {
      api.registerTool(createAskQuestionTool(options));
    },
  };
}

export const askQuestionPlugin: AgentPlugin = createAskQuestionPlugin();
