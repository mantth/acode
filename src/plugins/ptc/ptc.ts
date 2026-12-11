import { type Context, createContext, Script } from "node:vm";
import { z } from "zod";
import type { ToolCategory, ToolDefinition } from "../../core/types.js";
import type { AgentPlugin, PluginAPI } from "../types.js";

/**
 * Programmatic Tool Calling (PTC) plugin.
 *
 * Lets the model compose multiple tool calls as a single JavaScript program
 * instead of the ReAct-style call-wait-observe loop. The generated script runs
 * inside a `node:vm` sandbox with no I/O globals; the only capabilities it has
 * are pure computation plus calls to explicitly allowlisted tools via the
 * injected `tools` namespace (e.g. `await tools.web_search({...})`).
 *
 * Benefits (see "Deploying Programmatic Tool Calling for Large-Scale Agentic
 * Systems", EMNLP 2026 industry track): intermediate tool results stay inside
 * the interpreter and never enter the model context, loops/retries/branching
 * happen without extra model turns, cutting input tokens and latency on
 * multi-step tool workflows.
 *
 * Security boundaries (mirrors the LangChain DeepAgents PTC guidance):
 *   - Only tools in allowlisted categories are bridged (default: read/network).
 *     Mutating/exec tools (write/edit/bash/...) stay OUT of the sandbox so the
 *     normal per-call permission approval path is never bypassed.
 *   - Wall-clock timeout plus a hard cap on bridged tool calls per program.
 */

export interface PtcPluginOptions {
  /** Tool categories the sandbox program may call. Default: ["read", "network"]. */
  allowedCategories?: ToolCategory[];
  /** Max tool calls issued from inside one program (default 24). */
  maxToolCalls?: number;
  /** Program wall-clock limit in ms (default 60_000, hard cap 300_000). */
  timeoutMs?: number;
}

const DEFAULT_ALLOWED_CATEGORIES: ToolCategory[] = ["read", "network"];
const DEFAULT_MAX_TOOL_CALLS = 24;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 300_000;

const PtcExecuteParams = z.object({
  program: z
    .string()
    .min(1)
    .describe(
      "JavaScript source of an async function body. Call allowlisted tools with " +
        "`await tools.<tool_name>(args)` — loops, batching, filtering and retries are plain code. " +
        "Return the final value with `return`; intermediate results never reach the model. " +
        "Available globals: tools, JSON, Math, Date, console.log.",
    ),
});

interface PtcRunState {
  api: PluginAPI;
  abort: AbortController;
  callsIssued: number;
  maxToolCalls: number;
  log: string[];
}

function stringifySafe(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function makeSandboxContext(run: PtcRunState, toolNames: string[]): Context {
  // Bridge each allowlisted tool as an async function under `tools`.
  const tools: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {};
  for (const name of toolNames) {
    tools[name] = async (args: Record<string, unknown> = {}) => {
      if (run.abort.signal.aborted) throw new Error("PTC execution aborted");
      if (run.callsIssued >= run.maxToolCalls) {
        throw new Error(`PTC tool call budget exhausted (${run.maxToolCalls} calls)`);
      }
      run.callsIssued++;
      run.log.push(`→ ${name}`);
      const res = await run.api.executeTool(name, args, run.abort.signal);
      run.log.push(res.isError ? `✗ ${name}` : `✓ ${name}`);
      if (res.isError) {
        // Surface as a thrown Error so script-level try/catch can retry.
        throw new Error(`${name} failed: ${res.content}`);
      }
      return res.content;
    };
  }

  return createContext({
    tools,
    JSON,
    Math,
    Date,
    Promise,
    console: {
      log: (...args: unknown[]) => run.log.push(args.map(stringifySafe).join(" ")),
      warn: (...args: unknown[]) => run.log.push(`[warn] ${args.map(stringifySafe).join(" ")}`),
      error: (...args: unknown[]) => run.log.push(`[error] ${args.map(stringifySafe).join(" ")}`),
    },
    setTimeout: (fn: () => void, ms: number) => {
      // Bounded delay for retry/backoff patterns.
      return setTimeout(fn, Math.max(0, Math.min(ms, 2000)));
    },
  });
}

/**
 * Builds the `ptc_execute` tool definition.
 */
export function createPtcExecuteTool(
  api: PluginAPI,
  options: PtcPluginOptions = {},
): ToolDefinition {
  const allowedCategories = new Set(options.allowedCategories ?? DEFAULT_ALLOWED_CATEGORIES);
  const maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);

  const tool: ToolDefinition<typeof PtcExecuteParams> = {
    name: "ptc_execute",
    description:
      "Run a JavaScript program that composes multiple allowlisted tool calls (loops, batching, " +
      "filtering, retries) in a single step. Tools are callable via `await tools.<name>(args)`; " +
      "the program's return value is the only thing reported back — intermediate tool results do " +
      "not enter the conversation. Prefer this over issuing many sequential tool calls when the " +
      "workflow has clear code-shaped structure (fan-out over a list, fetch-then-filter, retry " +
      "with backoff).",
    category: "network",
    parameters: PtcExecuteParams,
    async execute(rawArgs, ctx) {
      const program = String((rawArgs as { program?: unknown }).program ?? "").trim();
      if (!program) return { content: "Missing `program` source.", isError: true };

      // Resolve allowlisted tool names from the live registry (snapshot per run
      // so dynamically registered/MCP tools discovered later are included).
      const toolNames = api
        .listTools()
        .filter((t) => allowedCategories.has(t.category))
        .map((t) => t.name);
      if (toolNames.length === 0) {
        return {
          content: "No tools available for PTC (none match the allowed categories).",
          isError: true,
        };
      }

      const abort = new AbortController();
      const onOuterAbort = () => abort.abort();
      ctx.signal.addEventListener("abort", onOuterAbort, { once: true });

      const run: PtcRunState = {
        api,
        abort,
        callsIssued: 0,
        maxToolCalls,
        log: [],
      };

      // Wrap the user program in an async IIFE so top-level `await` works.
      let script: Script;
      try {
        script = new Script(`(async () => {\n${program}\n})()`, {
          filename: "ptc-program.js",
        });
      } catch (err) {
        return {
          content: `Syntax error in program: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }

      const sandboxContext = makeSandboxContext(run, toolNames);
      const timer = setTimeout(() => abort.abort(), timeoutMs);

      let result: unknown;
      try {
        const promise = script.runInContext(sandboxContext, {
          timeout: timeoutMs,
          displayErrors: true,
        }) as Promise<unknown>;
        result = await promise;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const logTail = run.log.slice(-8).join("\n");
        return {
          content: `Program failed: ${message}${logTail ? `\nRecent tool calls:\n${logTail}` : ""}`,
          isError: true,
        };
      } finally {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onOuterAbort);
      }

      const output = stringifySafe(result);
      const callLines = run.log.filter((l) => l.startsWith("→"));
      const logLine =
        run.log.length > 0 ? `\nTool calls (${callLines.length}):\n${run.log.join("\n")}` : "";
      return {
        content: `${output}${logLine}`,
        details: { toolCalls: callLines.length },
      };
    },
  };
  return tool as unknown as ToolDefinition;
}

/**
 * Optional PTC plugin — enable via `plugins: ["ptc"]` in config.json or `--plugin ptc`.
 */
export function createPtcPlugin(options: PtcPluginOptions = {}): AgentPlugin {
  return {
    name: "ptc",
    version: "0.1.0",
    description:
      "Programmatic Tool Calling: lets the model compose allowlisted tool calls as sandboxed JavaScript programs (loops, batching, retries) instead of ReAct-style step-by-step calls",
    setup(api: PluginAPI) {
      api.registerTool(createPtcExecuteTool(api, options));
    },
  };
}

export const ptcPlugin: AgentPlugin = createPtcPlugin();
