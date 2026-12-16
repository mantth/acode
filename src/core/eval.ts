import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { loadConfig } from "../config/loader.js";
import type { AgentConfig } from "../config/types.js";
import type { LLMProvider } from "../llm/types.js";
import type { AgentPlugin } from "../plugins/types.js";
import { runSelfCheck } from "./selfcheck.js";
import { SessionRuntime } from "./session-runtime.js";
import { summarizeTraceFile, type TraceSummary, traceFilePath } from "./trace.js";
import type { ToolDefinition } from "./types.js";

/**
 * Offline evaluation harness — the tier that turns measurements into a comparison.
 *
 * `selfcheck` answers "did I break the build?" and `trace_summary` answers "how did that
 * particular run go?". Neither answers the only question that justifies changing a harness:
 * **on a fixed set of tasks, is the new version better than the old one?**
 *
 * This module runs declarative tasks in throwaway workspaces with strictly deterministic
 * checks (file state, command exit codes, self-check, tool usage), and folds each task's
 * trace metrics into a comparable report.
 *
 * Design constraints:
 * - Checks must be deterministic. No LLM-as-judge here: a noisy oracle makes the whole
 *   comparison meaningless, and it would also cost tokens per run.
 * - Every task gets its own temp workspace + home dir so tasks cannot contaminate each
 *   other (and a destructive task cannot touch the real filesystem).
 * - A task failure is data, not an exception: one broken task must never abort the suite.
 */

// --- Task declarations -----------------------------------------------------

const CheckSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("file_exists"),
    path: z.string().min(1),
    description: z.string().optional(),
  }),
  z.object({
    type: z.literal("file_absent"),
    path: z.string().min(1),
    description: z.string().optional(),
  }),
  z.object({
    type: z.literal("file_contains"),
    path: z.string().min(1),
    text: z.string(),
    description: z.string().optional(),
  }),
  z.object({
    type: z.literal("file_not_contains"),
    path: z.string().min(1),
    text: z.string(),
    description: z.string().optional(),
  }),
  z.object({
    type: z.literal("file_matches"),
    path: z.string().min(1),
    /** JavaScript regular expression source (applied with the `m` flag) */
    pattern: z.string().min(1),
    description: z.string().optional(),
  }),
  z.object({
    type: z.literal("command_succeeds"),
    command: z.string().min(1),
    timeoutMs: z.number().int().min(500).max(300_000).optional(),
    description: z.string().optional(),
  }),
  z.object({
    type: z.literal("selfcheck_passes"),
    description: z.string().optional(),
  }),
  z.object({
    type: z.literal("tool_called"),
    tool: z.string().min(1),
    /** Require at least this many calls (default: 1) */
    minCalls: z.number().int().min(1).optional(),
    description: z.string().optional(),
  }),
  z.object({
    type: z.literal("tool_not_called"),
    tool: z.string().min(1),
    description: z.string().optional(),
  }),
  z.object({
    type: z.literal("max_tool_errors"),
    /** Maximum tolerated failed tool executions across the whole task */
    max: z.number().int().min(0),
    description: z.string().optional(),
  }),
]);

export type EvalCheck = z.infer<typeof CheckSchema>;

export const EvalTaskSchema = z.object({
  /** Stable identifier used in reports and `--only` filtering */
  id: z.string().min(1),
  description: z.string().optional(),
  /** Prompt handed to the agent */
  prompt: z.string().min(1),
  /** Files created in the task workspace before the agent runs */
  setup: z.record(z.string(), z.string()).default({}),
  /** Deterministic assertions evaluated after the run */
  checks: z.array(CheckSchema).default([]),
  /** Optional per-task overrides forwarded to loadConfig */
  permissionMode: z.enum(["default", "read-only", "auto-edit", "full-auto"]).optional(),
  maxInnerSteps: z.number().int().min(0).optional(),
  maxToolCallsPerTurn: z.number().int().min(0).optional(),
  /** Skip this task (kept in the file so it can be re-enabled deliberately) */
  skip: z.boolean().optional(),
});

export type EvalTask = z.infer<typeof EvalTaskSchema>;

export const EvalSuiteSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  tasks: z.array(EvalTaskSchema).min(1),
});

export type EvalSuite = z.infer<typeof EvalSuiteSchema>;
/** Authoring shape: `setup` / `checks` may be omitted and are filled by the schema defaults. */
export type EvalSuiteInput = z.input<typeof EvalSuiteSchema>;
export type EvalTaskInput = z.input<typeof EvalTaskSchema>;

/** Loads and validates a suite from a JSON file. */
export function loadEvalSuite(path: string): EvalSuite {
  const raw = readFileSync(path, "utf8");
  return EvalSuiteSchema.parse(JSON.parse(raw));
}

// --- Results ---------------------------------------------------------------

export interface EvalCheckResult {
  type: string;
  description: string;
  passed: boolean;
  detail?: string;
}

export interface EvalTaskResult {
  id: string;
  description?: string;
  skipped: boolean;
  passed: boolean;
  durationMs: number;
  checks: EvalCheckResult[];
  failedChecks: number;
  /** Aggregated runtime metrics for this task, when a trace was produced */
  metrics?: {
    turns: number;
    toolCalls: number;
    toolErrors: number;
    toolErrorRate: number;
    inputTokens: number;
    outputTokens: number;
    cacheHitRatio: number;
    stopReasons: Record<string, number>;
    tools: Record<string, number>;
    /** Turns cut short by a limit (higher means the budget is too tight) */
    progressCheckpoints: number;
  };
  error?: string;
}

export interface EvalSuiteReport {
  suite: string;
  startedAt: string;
  durationMs: number;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  /** passed / (total - skipped), 0 when nothing ran */
  passRate: number;
  tasks: EvalTaskResult[];
  aggregate: {
    avgTurns: number;
    avgToolCalls: number;
    avgToolErrorRate: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    avgCacheHitRatio: number;
  };
}

export interface RunEvalSuiteOptions {
  suite: EvalSuite | EvalSuiteInput;
  /** Provider name registered for the run (default: "eval-provider") */
  providerName?: string;
  /** Required: the suite needs a model to exercise */
  provider: LLMProvider;
  model?: string;
  /** Base config merged into per-task configs */
  config?: AgentConfig;
  /** Extra plugins registered on every task runtime */
  plugins?: AgentPlugin[];
  /** Only run these task ids */
  only?: string[];
  /** Persist per-task JSON results to this directory */
  outputDir?: string;
  /** Keep temp workspaces around for debugging */
  keepWorkspaces?: boolean;
  signal?: AbortSignal;
  /** Called after each task finishes (progress reporting) */
  onTaskComplete?: (result: EvalTaskResult) => void;
  env?: NodeJS.ProcessEnv;
}

// --- Check evaluation ------------------------------------------------------

function resolveTaskPath(workspaceRoot: string, target: string): string {
  return isAbsolute(target) ? target : resolve(workspaceRoot, target);
}

async function runShellCommand(params: {
  command: string;
  cwd: string;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}): Promise<{ ok: boolean; detail: string }> {
  // Reuse the self-check runner's shell resolution & process-tree cleanup by
  // expressing the command as a one-off self-check step.
  const report = await runSelfCheck({
    workspaceRoot: params.cwd,
    autoInstall: false,
    commands: [{ id: "command", command: params.command, timeoutMs: params.timeoutMs }],
    env: params.env,
    outputMaxChars: 800,
  });
  const step = report.steps[0];
  if (!step) return { ok: false, detail: "command did not run" };
  if (step.passed) return { ok: true, detail: "exit 0" };
  const reason = step.timedOut ? "timed out" : `exit ${step.exitCode ?? "null"}`;
  return { ok: false, detail: step.output ? `${reason}: ${step.output}` : reason };
}

function describeCheck(check: EvalCheck): string {
  if (check.description) return check.description;
  switch (check.type) {
    case "file_exists":
      return `${check.path} exists`;
    case "file_absent":
      return `${check.path} is absent`;
    case "file_contains":
      return `${check.path} contains ${JSON.stringify(check.text)}`;
    case "file_not_contains":
      return `${check.path} does not contain ${JSON.stringify(check.text)}`;
    case "file_matches":
      return `${check.path} matches /${check.pattern}/`;
    case "command_succeeds":
      return `command succeeds: ${check.command}`;
    case "selfcheck_passes":
      return "workspace self-check passes";
    case "tool_called":
      return `tool ${check.tool} called${check.minCalls ? ` >= ${check.minCalls}x` : ""}`;
    case "tool_not_called":
      return `tool ${check.tool} not called`;
    case "max_tool_errors":
      return `at most ${check.max} tool error(s)`;
    default:
      return "unknown check";
  }
}

interface CheckContext {
  workspaceRoot: string;
  trace: TraceSummary | null;
  selfCheckConfig?: AgentConfig["selfCheck"];
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

async function evaluateCheck(check: EvalCheck, ctx: CheckContext): Promise<EvalCheckResult> {
  const base = { type: check.type, description: describeCheck(check) };
  const toolCallsFor = (name: string): number => ctx.trace?.tools[name]?.calls ?? 0;

  try {
    switch (check.type) {
      case "file_exists": {
        const path = resolveTaskPath(ctx.workspaceRoot, check.path);
        return { ...base, passed: existsSync(path), detail: path };
      }
      case "file_absent": {
        const path = resolveTaskPath(ctx.workspaceRoot, check.path);
        return { ...base, passed: !existsSync(path), detail: path };
      }
      case "file_contains":
      case "file_not_contains":
      case "file_matches": {
        const path = resolveTaskPath(ctx.workspaceRoot, check.path);
        if (!existsSync(path)) {
          return { ...base, passed: false, detail: `file not found: ${path}` };
        }
        const content = readFileSync(path, "utf8");
        if (check.type === "file_contains") {
          const found = content.includes(check.text);
          return { ...base, passed: found, detail: found ? "found" : "text not found" };
        }
        if (check.type === "file_not_contains") {
          const found = content.includes(check.text);
          return {
            ...base,
            passed: !found,
            detail: found ? "text unexpectedly present" : "absent",
          };
        }
        let matched = false;
        try {
          matched = new RegExp(check.pattern, "m").test(content);
        } catch (err) {
          return {
            ...base,
            passed: false,
            detail: `invalid pattern: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        return { ...base, passed: matched, detail: matched ? "matched" : "no match" };
      }
      case "command_succeeds": {
        const result = await runShellCommand({
          command: check.command,
          cwd: ctx.workspaceRoot,
          timeoutMs: check.timeoutMs ?? 60_000,
          env: ctx.env,
        });
        return { ...base, passed: result.ok, detail: result.detail };
      }
      case "selfcheck_passes": {
        const report = await runSelfCheck({
          workspaceRoot: ctx.workspaceRoot,
          commands: ctx.selfCheckConfig?.commands,
          timeoutMs: ctx.selfCheckConfig?.timeoutMs,
          autoInstall: ctx.selfCheckConfig?.autoInstall,
          stopOnFirstFailure: ctx.selfCheckConfig?.stopOnFirstFailure,
          failOnMissingChecks: ctx.selfCheckConfig?.failOnMissingChecks,
          signal: ctx.signal,
          env: ctx.env,
        });
        return {
          ...base,
          passed: report.passed,
          detail: report.passed ? "checks passed" : `failed: ${report.failedStepIds.join(", ")}`,
        };
      }
      case "tool_called": {
        const calls = toolCallsFor(check.tool);
        const min = check.minCalls ?? 1;
        return { ...base, passed: calls >= min, detail: `${calls} call(s)` };
      }
      case "tool_not_called": {
        const calls = toolCallsFor(check.tool);
        return { ...base, passed: calls === 0, detail: `${calls} call(s)` };
      }
      case "max_tool_errors": {
        const errors = ctx.trace?.toolErrors ?? 0;
        return { ...base, passed: errors <= check.max, detail: `${errors} error(s)` };
      }
      default:
        return { ...base, passed: false, detail: "unsupported check type" };
    }
  } catch (err) {
    return {
      ...base,
      passed: false,
      detail: `check threw: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// --- Execution -------------------------------------------------------------

function metricsFromTrace(trace: TraceSummary | null): EvalTaskResult["metrics"] {
  if (!trace || trace.records === 0) return undefined;
  const tools: Record<string, number> = {};
  for (const [name, stats] of Object.entries(trace.tools)) {
    tools[name] = stats.calls;
  }
  return {
    turns: trace.turns,
    toolCalls: trace.toolCalls,
    toolErrors: trace.toolErrors,
    toolErrorRate: trace.toolErrorRate,
    inputTokens: trace.usage.inputTokens,
    outputTokens: trace.usage.outputTokens,
    cacheHitRatio: trace.cacheHitRatio,
    stopReasons: trace.stopReasons,
    tools,
    progressCheckpoints: trace.progressCheckpoints,
  };
}

function emptyTaskResult(task: EvalTask, skipped: boolean): EvalTaskResult {
  return {
    id: task.id,
    description: task.description,
    skipped,
    passed: !skipped,
    durationMs: 0,
    checks: [],
    failedChecks: 0,
  };
}

/**
 * Runs one task in an isolated temp workspace + temp home dir.
 */
async function runSingleTask(
  task: EvalTask,
  options: RunEvalSuiteOptions,
  providerName: string,
  model: string,
): Promise<EvalTaskResult> {
  if (task.skip) return emptyTaskResult(task, true);

  const startedAt = Date.now();
  const workspaceRoot = mkdtempSync(join(tmpdir(), `acode-eval-${slug(task.id)}-`));
  const homeDir = mkdtempSync(join(tmpdir(), `acode-eval-home-${slug(task.id)}-`));
  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    CI: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };

  let runtime: SessionRuntime | null = null;
  const result: EvalTaskResult = emptyTaskResult(task, false);

  try {
    // Seed the workspace exactly as the task declares.
    for (const [relPath, content] of Object.entries(task.setup)) {
      const target = resolveTaskPath(workspaceRoot, relPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, "utf8");
    }

    const baseConfig =
      options.config ?? loadConfig({ workspaceRoot, homeDir, env, overrides: { providers: {} } });

    const config = loadConfig({
      workspaceRoot,
      homeDir,
      env,
      overrides: {
        ...baseConfig,
        defaultProvider: providerName,
        defaultModel: model,
        providers: {
          ...baseConfig.providers,
          [providerName]: { protocol: "openai-compat", models: [model] },
        },
        ...(task.permissionMode ? { permissionMode: task.permissionMode } : {}),
        ...(task.maxInnerSteps !== undefined ? { maxInnerSteps: task.maxInnerSteps } : {}),
        ...(task.maxToolCallsPerTurn !== undefined
          ? { maxToolCallsPerTurn: task.maxToolCallsPerTurn }
          : {}),
      },
    });

    const evalPlugin: AgentPlugin = {
      name: `eval-provider-${providerName}`,
      setup(api) {
        api.registerProvider(providerName, options.provider);
      },
    };

    runtime = await SessionRuntime.create({
      workspaceRoot,
      homeDir,
      config,
      connectMcp: false,
      syncRemoteModels: false,
      // Eval runs are headless: never block on an interactive approval prompt.
      plugins: [evalPlugin, ...(options.plugins ?? [])],
    });
    runtime.setApprovalHandler(async () => "allow");

    const sessionId = runtime.getSessionInfo().sessionId;
    await runtime.prompt(task.prompt);
    runtime.traceSink?.flush();

    const tracePath = traceFilePath(join(runtime.workspace.workspaceDataDir, "traces"), sessionId);
    const trace = summarizeTraceFile(tracePath);
    result.metrics = metricsFromTrace(trace);

    const checkCtx: CheckContext = {
      workspaceRoot,
      trace: trace.records > 0 ? trace : null,
      selfCheckConfig: config.selfCheck,
      env,
      signal: options.signal,
    };

    for (const check of task.checks) {
      const checkResult = await evaluateCheck(check, checkCtx);
      result.checks.push(checkResult);
      if (!checkResult.passed) result.failedChecks += 1;
    }

    result.passed = result.failedChecks === 0;
  } catch (err) {
    result.passed = false;
    result.error = err instanceof Error ? err.message : String(err);
  } finally {
    result.durationMs = Date.now() - startedAt;
    try {
      await runtime?.dispose();
    } catch {
      // Disposal failures must not mask the task verdict.
    }
    if (!options.keepWorkspaces) {
      try {
        rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        rmSync(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // Windows may still hold handles; leaving a temp dir behind is harmless.
      }
    }
  }

  return result;
}

function slug(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .slice(0, 24) || "task"
  );
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/**
 * Runs an eval suite and produces a comparable report.
 */
export async function runEvalSuite(options: RunEvalSuiteOptions): Promise<EvalSuiteReport> {
  const providerName = options.providerName ?? "eval-provider";
  const model = options.model ?? "eval-model";
  const startedAt = Date.now();
  // Accept the authoring shape (setup/checks omitted) and normalize it once.
  const suite = EvalSuiteSchema.parse(options.suite);

  const only = options.only && options.only.length > 0 ? new Set(options.only) : null;
  const tasks = only ? suite.tasks.filter((t) => only.has(t.id)) : suite.tasks;

  const results: EvalTaskResult[] = [];
  for (const task of tasks) {
    if (options.signal?.aborted) break;
    const result = await runSingleTask(task, options, providerName, model);
    results.push(result);
    options.onTaskComplete?.(result);
  }

  const executed = results.filter((r) => !r.skipped);
  const passed = executed.filter((r) => r.passed).length;

  const withMetrics = executed.filter((r) => r.metrics);
  const report: EvalSuiteReport = {
    suite: suite.name,
    startedAt: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
    total: results.length,
    passed,
    failed: executed.length - passed,
    skipped: results.length - executed.length,
    passRate: executed.length > 0 ? passed / executed.length : 0,
    tasks: results,
    aggregate: {
      avgTurns: average(withMetrics.map((r) => r.metrics?.turns ?? 0)),
      avgToolCalls: average(withMetrics.map((r) => r.metrics?.toolCalls ?? 0)),
      avgToolErrorRate: average(withMetrics.map((r) => r.metrics?.toolErrorRate ?? 0)),
      totalInputTokens: withMetrics.reduce((sum, r) => sum + (r.metrics?.inputTokens ?? 0), 0),
      totalOutputTokens: withMetrics.reduce((sum, r) => sum + (r.metrics?.outputTokens ?? 0), 0),
      avgCacheHitRatio: average(withMetrics.map((r) => r.metrics?.cacheHitRatio ?? 0)),
    },
  };

  if (options.outputDir) {
    try {
      mkdirSync(options.outputDir, { recursive: true });
      const stamp = report.startedAt.replace(/[:.]/g, "-");
      writeFileSync(
        join(options.outputDir, `${slug(report.suite)}-${stamp}.json`),
        `${JSON.stringify(report, null, 2)}\n`,
        "utf8",
      );
    } catch {
      // Persisting the report is best-effort.
    }
  }

  return report;
}

// --- Reporting -------------------------------------------------------------

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/** Renders a suite report for a terminal / model consumption. */
export function formatEvalReport(report: EvalSuiteReport): string {
  const lines: string[] = [
    `Eval suite "${report.suite}" — ${report.passed}/${report.total - report.skipped} passed (${pct(report.passRate)})`,
    `duration ${(report.durationMs / 1000).toFixed(1)}s · skipped ${report.skipped}`,
    "",
    "task                                      verdict  turns tools errs  tokens",
  ];

  for (const task of report.tasks) {
    const name = task.id.padEnd(40).slice(0, 40);
    if (task.skipped) {
      lines.push(`${name}  SKIP`);
      continue;
    }
    const verdict = task.passed ? "PASS  " : "FAIL  ";
    const metrics = task.metrics;
    const turns = metrics ? String(metrics.turns).padStart(5) : "    -";
    const tools = metrics ? String(metrics.toolCalls).padStart(5) : "    -";
    const errs = metrics ? String(metrics.toolErrors).padStart(4) : "   -";
    const tokens = metrics
      ? String(metrics.inputTokens + metrics.outputTokens).padStart(7)
      : "      -";
    lines.push(`${name}  ${verdict}${turns}${tools}${errs}${tokens}`);
  }

  const failures = report.tasks.filter((t) => !t.skipped && !t.passed);
  if (failures.length > 0) {
    lines.push("", "failures:");
    for (const task of failures) {
      lines.push(`- ${task.id}`);
      if (task.error) lines.push(`    error: ${task.error}`);
      for (const check of task.checks) {
        if (check.passed) continue;
        lines.push(`    ✗ ${check.description}${check.detail ? ` — ${check.detail}` : ""}`);
      }
    }
  }

  const agg = report.aggregate;
  lines.push(
    "",
    `aggregate: avgTurns=${agg.avgTurns.toFixed(2)} avgToolCalls=${agg.avgToolCalls.toFixed(2)} ` +
      `avgToolErrorRate=${pct(agg.avgToolErrorRate)} avgCacheHit=${pct(agg.avgCacheHitRatio)}`,
    `tokens: in=${agg.totalInputTokens} out=${agg.totalOutputTokens}`,
  );

  return lines.join("\n");
}

/**
 * Diffs two reports so a harness change can be judged as better / worse / neutral.
 */
export function compareEvalReports(
  before: EvalSuiteReport,
  after: EvalSuiteReport,
): {
  passRateDelta: number;
  regressions: string[];
  fixed: string[];
  stillFailing: string[];
  newlyPassing: string[];
  summary: string;
} {
  const beforeById = new Map(before.tasks.map((t) => [t.id, t]));
  const regressions: string[] = [];
  const fixed: string[] = [];
  const stillFailing: string[] = [];

  for (const task of after.tasks) {
    const prev = beforeById.get(task.id);
    if (!prev || task.skipped || prev.skipped) continue;
    if (prev.passed && !task.passed) regressions.push(task.id);
    else if (!prev.passed && task.passed) fixed.push(task.id);
    else if (!task.passed) stillFailing.push(task.id);
  }

  const passRateDelta = after.passRate - before.passRate;
  const lines = [
    `passRate ${pct(before.passRate)} → ${pct(after.passRate)} (${passRateDelta >= 0 ? "+" : ""}${(passRateDelta * 100).toFixed(1)}pt)`,
    `avgToolCalls ${before.aggregate.avgToolCalls.toFixed(2)} → ${after.aggregate.avgToolCalls.toFixed(2)}`,
    `avgToolErrorRate ${pct(before.aggregate.avgToolErrorRate)} → ${pct(after.aggregate.avgToolErrorRate)}`,
    `avgCacheHit ${pct(before.aggregate.avgCacheHitRatio)} → ${pct(after.aggregate.avgCacheHitRatio)}`,
  ];
  if (regressions.length > 0) lines.push(`regressions: ${regressions.join(", ")}`);
  if (fixed.length > 0) lines.push(`fixed: ${fixed.join(", ")}`);
  if (stillFailing.length > 0) lines.push(`still failing: ${stillFailing.join(", ")}`);
  if (regressions.length === 0 && fixed.length === 0) {
    lines.push("no task-level verdict changes");
  }

  return {
    passRateDelta,
    regressions,
    fixed,
    stillFailing,
    newlyPassing: fixed,
    summary: lines.join("\n"),
  };
}

// --- Merge gate ------------------------------------------------------------

export interface EvalGateSuiteResult {
  /** Suite file that was run */
  path: string;
  suite: string;
  passRate: number;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  /** Task ids that failed (kept short so a gate report stays readable) */
  failedTaskIds: string[];
  error?: string;
}

export interface EvalGateResult {
  ok: boolean;
  /** Aggregated pass rate across every suite that ran */
  passRate: number;
  minPassRate: number;
  suites: EvalGateSuiteResult[];
  summary: string;
}

/**
 * Resolves configured suite paths against a root, dropping ones that do not exist.
 *
 * A missing suite is reported rather than silently ignored: a gate that passes because its
 * suite file was deleted is worse than no gate at all.
 */
export function resolveEvalSuitePaths(
  root: string,
  suites: string[],
): { found: string[]; missing: string[] } {
  const found: string[] = [];
  const missing: string[] = [];
  for (const suite of suites) {
    const absolute = isAbsolute(suite) ? suite : resolve(root, suite);
    if (existsSync(absolute)) found.push(absolute);
    else missing.push(suite);
  }
  return { found, missing };
}

/** Renders a gate result for humans and for the HTTP response. */
export function formatEvalGateResult(result: EvalGateResult): string {
  const lines = [
    `Eval gate ${result.ok ? "PASSED" : "FAILED"} — pass rate ${pct(result.passRate)} (required ${pct(result.minPassRate)})`,
  ];
  for (const suite of result.suites) {
    const verdict = suite.error ? "ERROR" : suite.passRate >= result.minPassRate ? "PASS" : "FAIL";
    lines.push(
      `- ${verdict} ${suite.suite}: ${suite.passed}/${suite.passed + suite.failed} tasks (${pct(suite.passRate)}, ${(suite.durationMs / 1000).toFixed(1)}s)`,
    );
    if (suite.error) lines.push(`    error: ${suite.error}`);
    if (suite.failedTaskIds.length > 0) {
      const shown = suite.failedTaskIds.slice(0, 8);
      const extra = suite.failedTaskIds.length - shown.length;
      lines.push(`    failing: ${shown.join(", ")}${extra > 0 ? ` (+${extra} more)` : ""}`);
    }
  }
  return lines.join("\n");
}

export interface RunEvalGateOptions {
  /** Directory the suite paths are resolved against (the worktree under review) */
  root: string;
  suites: string[];
  provider: LLMProvider;
  providerName?: string;
  model?: string;
  config?: AgentConfig;
  /** Minimum pass rate required to allow the merge (default: 1) */
  minPassRate?: number;
  outputDir?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

/**
 * Runs every configured suite and decides whether the merge may proceed.
 *
 * Used by the worktree merge gate so "isolated and self-checked" also means "the agent still
 * passes its behavioural tasks" — a self-check cannot tell that a prompt or tool-description
 * change made the agent dumber.
 */
export async function runEvalGate(options: RunEvalGateOptions): Promise<EvalGateResult> {
  const minPassRate = options.minPassRate ?? 1;
  const { found, missing } = resolveEvalSuitePaths(options.root, options.suites);

  const suites: EvalGateSuiteResult[] = [];
  for (const suitePath of missing) {
    suites.push({
      path: suitePath,
      suite: suitePath,
      passRate: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      durationMs: 0,
      failedTaskIds: [],
      error: "suite file not found",
    });
  }

  for (const suitePath of found) {
    if (options.signal?.aborted) break;
    try {
      const suite = loadEvalSuite(suitePath);
      const report = await runEvalSuite({
        suite,
        provider: options.provider,
        providerName: options.providerName,
        model: options.model,
        config: options.config,
        outputDir: options.outputDir,
        signal: options.signal,
        env: options.env,
      });
      suites.push({
        path: suitePath,
        suite: report.suite,
        passRate: report.passRate,
        passed: report.passed,
        failed: report.failed,
        skipped: report.skipped,
        durationMs: report.durationMs,
        failedTaskIds: report.tasks.filter((t) => !t.skipped && !t.passed).map((t) => t.id),
      });
    } catch (err) {
      suites.push({
        path: suitePath,
        suite: suitePath,
        passRate: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        durationMs: 0,
        failedTaskIds: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const executed = suites.filter((suite) => !suite.error && suite.passed + suite.failed > 0);
  const totalPassed = executed.reduce((sum, suite) => sum + suite.passed, 0);
  const totalRun = executed.reduce((sum, suite) => sum + suite.passed + suite.failed, 0);
  const passRate = totalRun > 0 ? totalPassed / totalRun : 0;
  // Any errored/missing suite blocks the merge: an unrunnable gate is not a passing gate.
  const hasBrokenSuite = suites.some((suite) => suite.error);
  const ok = !hasBrokenSuite && totalRun > 0 && passRate >= minPassRate;

  const result: EvalGateResult = {
    ok,
    passRate,
    minPassRate,
    suites,
    summary: "",
  };
  result.summary = formatEvalGateResult(result);
  return result;
}

// --- Tool surface ----------------------------------------------------------

const EvalRunParams = z.object({
  suitePath: z
    .string()
    .min(1)
    .describe("Path to a JSON eval suite file, relative to the workspace root or absolute"),
  only: z.array(z.string()).optional().describe("Run only these task ids"),
  outputDir: z
    .string()
    .optional()
    .describe("Directory to persist per-run JSON reports (relative to workspace root)"),
});

/**
 * Registers the `eval_run` tool.
 *
 * Eval runs spend real tokens, so this is opt-in via `evals.enabled`, and the tool
 * reuses the caller's own provider rather than inventing one.
 */
export function createEvalTools(params: {
  workspaceRoot: string;
  config: AgentConfig;
  resolveProvider: (providerName: string) => LLMProvider;
  env?: NodeJS.ProcessEnv;
}): ToolDefinition[] {
  const tool: ToolDefinition<typeof EvalRunParams> = {
    name: "eval_run",
    description:
      "Run a JSON-defined offline eval suite and return a pass rate plus per-task metrics (turns, tool calls, tool error rate, tokens). Use it to check whether a change improved agent behaviour against a fixed task set. Spends real tokens, so only run when asked.",
    category: "execute",
    group: "quality",
    parameters: EvalRunParams,
    async execute(rawArgs, ctx) {
      if (!params.config.evals.enabled) {
        return { content: "Eval runs are disabled (evals.enabled = false).", isError: true };
      }
      const args = rawArgs as z.infer<typeof EvalRunParams>;
      const suitePath = isAbsolute(args.suitePath)
        ? args.suitePath
        : resolve(params.workspaceRoot, args.suitePath);

      if (!existsSync(suitePath)) {
        return { content: `Eval suite not found: ${suitePath}`, isError: true };
      }

      let suite: EvalSuite;
      try {
        suite = loadEvalSuite(suitePath);
      } catch (err) {
        return {
          content: `Invalid eval suite: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }

      const providerName = params.config.defaultProvider;
      let provider: LLMProvider;
      try {
        provider = params.resolveProvider(providerName);
      } catch (err) {
        return {
          content: `Cannot resolve provider "${providerName}" for eval run: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }

      const outputDir = args.outputDir
        ? isAbsolute(args.outputDir)
          ? args.outputDir
          : resolve(params.workspaceRoot, args.outputDir)
        : params.config.evals.outputDir
          ? resolve(params.workspaceRoot, params.config.evals.outputDir)
          : undefined;

      const report = await runEvalSuite({
        suite,
        provider,
        providerName,
        model: params.config.defaultModel || "eval-model",
        config: params.config,
        only: args.only,
        outputDir,
        signal: ctx.signal,
        env: params.env,
      });

      return {
        content: formatEvalReport(report),
        isError: report.passed === 0 && report.failed > 0,
        details: {
          suite: report.suite,
          passRate: report.passRate,
          passed: report.passed,
          failed: report.failed,
          skipped: report.skipped,
          avgToolErrorRate: report.aggregate.avgToolErrorRate,
        },
      };
    },
  };

  return [tool];
}

/** Lists the relative path of a suite's tasks that would run — handy for CI. */
export function describeSuite(suite: EvalSuite): string {
  const lines = [`${suite.name} — ${suite.tasks.length} task(s)`];
  if (suite.description) lines.push(suite.description);
  for (const task of suite.tasks) {
    lines.push(`- ${task.id}${task.skip ? " (skipped)" : ""}`);
    lines.push(`    prompt: ${task.prompt.split("\n")[0]}`);
    for (const check of task.checks) {
      lines.push(`    check: ${describeCheck(check)}`);
    }
  }
  return lines.join("\n");
}

/** Relative path helper, exposed for suite authors and tests. */
export function toWorkspaceRelative(workspaceRoot: string, target: string): string {
  return relative(workspaceRoot, resolveTaskPath(workspaceRoot, target));
}
