import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { SelfCheckConfig } from "../config/types.js";
import { resolveHostShell } from "./sandbox.js";
import type { ToolDefinition } from "./types.js";

/**
 * Self-check runner — the "verify" half of the self-iteration loop.
 *
 * Without an objective verdict, an agent editing its own harness cannot tell whether a
 * change made things better, worse, or merely different. This module turns the ad-hoc
 * "run the tests and eyeball the output" workflow into a machine-checkable report that
 * can gate a worktree merge.
 *
 * Design constraints:
 * - Checks are auto-detected from `package.json` scripts so any JS repo works out of the box,
 *   with explicit `selfCheck.commands` config as an override.
 * - Commands run through `resolveHostShell()` so Windows gets Git Bash instead of WSL bash.
 * - Output is captured with a hard cap and head+tail preview so a noisy test run cannot
 *   blow up the caller's context window.
 */

const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_CAPTURED_CHARS = 512 * 1024;
const DEFAULT_OUTPUT_MAX_CHARS = 6_000;
const KILL_GRACE_MS = 2_000;

/** Scripts probed, in order, when no explicit `selfCheck.commands` are configured. */
const SELF_CHECK_SCRIPTS = ["typecheck", "lint", "test"] as const;

export type PackageManager = "pnpm" | "yarn" | "npm" | "bun";

const PACKAGE_MANAGERS: readonly PackageManager[] = ["pnpm", "yarn", "npm", "bun"];

const LOCKFILES: ReadonlyArray<readonly [string, PackageManager]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
];

export interface SelfCheckCommand {
  id: string;
  command: string;
  timeoutMs?: number;
  /** Optional failures are reported but do not fail the overall verdict. */
  optional?: boolean;
}

export interface SelfCheckStepResult {
  id: string;
  command: string;
  passed: boolean;
  optional: boolean;
  skipped: boolean;
  skipReason?: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  output: string;
}

export type SelfCheckReason = "checks-passed" | "checks-failed" | "no-checks-detected" | "disabled";

export interface SelfCheckReport {
  workspaceRoot: string;
  packageManager: PackageManager | null;
  passed: boolean;
  reason: SelfCheckReason;
  startedAt: string;
  durationMs: number;
  steps: SelfCheckStepResult[];
  installStep?: SelfCheckStepResult;
  failedStepIds: string[];
}

export interface RunSelfCheckOptions {
  workspaceRoot: string;
  /** Explicit commands; empty/undefined enables auto-detection from package.json. */
  commands?: SelfCheckCommand[];
  timeoutMs?: number;
  /** Install dependencies first when `node_modules` is missing (needed for fresh worktrees). */
  autoInstall?: boolean;
  stopOnFirstFailure?: boolean;
  /** Treat "no checks detected" as a failure (default: false, reported but not blocking). */
  failOnMissingChecks?: boolean;
  /** Restrict execution to these check ids. */
  only?: string[];
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  outputMaxChars?: number;
}

interface PackageJsonShape {
  scripts?: Record<string, string>;
  packageManager?: string;
}

interface RawExecResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  output: string;
  durationMs: number;
}

function isPackageManager(value: string): value is PackageManager {
  return (PACKAGE_MANAGERS as readonly string[]).includes(value);
}

function readPackageJson(workspaceRoot: string): PackageJsonShape | null {
  const file = join(workspaceRoot, "package.json");
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as PackageJsonShape;
  } catch {
    return null;
  }
}

/**
 * Detects the package manager from `packageManager` in package.json, then lockfiles.
 * Returns null when the directory has no package.json at all.
 */
export function detectPackageManager(workspaceRoot: string): PackageManager | null {
  const pkg = readPackageJson(workspaceRoot);
  const declared = pkg?.packageManager?.split("@")[0]?.trim().toLowerCase();
  if (declared && isPackageManager(declared)) return declared;
  for (const [file, pm] of LOCKFILES) {
    if (existsSync(join(workspaceRoot, file))) return pm;
  }
  return pkg ? "npm" : null;
}

/**
 * Auto-detects self-check commands from the `typecheck` / `lint` / `test` package scripts.
 */
export function detectSelfCheckCommands(workspaceRoot: string): SelfCheckCommand[] {
  const pkg = readPackageJson(workspaceRoot);
  const scripts = pkg?.scripts;
  if (!scripts) return [];
  const pm = detectPackageManager(workspaceRoot) ?? "npm";
  const detected: SelfCheckCommand[] = [];
  for (const script of SELF_CHECK_SCRIPTS) {
    if (typeof scripts[script] === "string" && scripts[script].trim()) {
      detected.push({ id: script, command: `${pm} run ${script}` });
    }
  }
  return detected;
}

function installCommandFor(pm: PackageManager): string {
  switch (pm) {
    case "pnpm":
      return "pnpm install --prefer-offline";
    case "yarn":
      return "yarn install --prefer-offline";
    case "bun":
      return "bun install";
    default:
      return "npm install --no-audit --no-fund";
  }
}

export function previewOutput(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  const headLen = Math.floor(maxChars * 0.35);
  const tailLen = Math.max(0, maxChars - headLen);
  const omitted = raw.length - maxChars;
  return `${raw.slice(0, headLen)}\n\n... [${omitted} chars omitted] ...\n\n${raw.slice(raw.length - tailLen)}`;
}

async function execCommand(params: {
  command: string;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  env: NodeJS.ProcessEnv;
}): Promise<RawExecResult> {
  const { command, cwd, timeoutMs, signal, env } = params;
  const startedAt = Date.now();

  if (signal?.aborted) {
    return { exitCode: null, timedOut: false, aborted: true, output: "", durationMs: 0 };
  }

  const spec = resolveHostShell(command, { env });

  return await new Promise<RawExecResult>((resolvePromise) => {
    let child: ReturnType<typeof spawn> | undefined;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let captured = 0;
    let output = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let hardStopTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (hardStopTimer) clearTimeout(hardStopTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({
        exitCode: aborted ? null : exitCode,
        timedOut,
        aborted,
        output: output.trimEnd(),
        durationMs: Date.now() - startedAt,
      });
    };

    const killChild = () => {
      if (!child || child.killed) return;
      const pid = child.pid;
      // On Windows, killing the shell wrapper leaves grandchildren (e.g. node) running,
      // which leaks processes and keeps the working directory locked. Kill the whole tree.
      if (process.platform === "win32" && pid) {
        try {
          spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          }).unref();
        } catch {
          // taskkill unavailable: fall through to the generic signal path.
        }
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Child may have already exited between the check and the signal.
      }
      graceTimer = setTimeout(() => {
        try {
          child?.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }, KILL_GRACE_MS);
      graceTimer.unref?.();
    };

    function onAbort(): void {
      aborted = true;
      killChild();
      hardStopTimer = setTimeout(() => finish(null), KILL_GRACE_MS + 250);
      hardStopTimer.unref?.();
    }

    const append = (chunk: Buffer) => {
      if (captured >= MAX_CAPTURED_CHARS) return;
      const remaining = MAX_CAPTURED_CHARS - captured;
      const text = chunk.toString("utf8");
      output += text.slice(0, remaining);
      captured += Math.min(text.length, remaining);
    };

    try {
      child = spawn(spec.file, spec.args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      output = `Failed to spawn "${spec.file}": ${err instanceof Error ? err.message : String(err)}`;
      finish(null);
      return;
    }

    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (err) => {
      output += `\n${err instanceof Error ? err.message : String(err)}`;
      finish(null);
    });
    child.on("close", (code) => finish(code));

    timer = setTimeout(() => {
      timedOut = true;
      killChild();
      // Hard fallback: a stuck grandchild can keep the pipes open forever, so never
      // let a non-responsive check hang the caller (and the merge gate).
      hardStopTimer = setTimeout(() => finish(null), KILL_GRACE_MS + 250);
      hardStopTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Normalize output so reports are comparable across runs (and across terminals).
    CI: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    ...overrides,
  };
}

function needsInstall(workspaceRoot: string): boolean {
  return !existsSync(join(workspaceRoot, "node_modules"));
}

/**
 * Runs the configured (or auto-detected) self-check suite in `workspaceRoot`.
 */
export async function runSelfCheck(options: RunSelfCheckOptions): Promise<SelfCheckReport> {
  const workspaceRoot = options.workspaceRoot;
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const outputMaxChars = options.outputMaxChars ?? DEFAULT_OUTPUT_MAX_CHARS;
  const env = buildEnv(options.env);
  const packageManager = detectPackageManager(workspaceRoot);

  const configured = options.commands && options.commands.length > 0 ? options.commands : null;
  const detectedCommands = configured ?? detectSelfCheckCommands(workspaceRoot);
  const only = options.only && options.only.length > 0 ? new Set(options.only) : null;
  const commands = only ? detectedCommands.filter((c) => only.has(c.id)) : detectedCommands;

  const steps: SelfCheckStepResult[] = [];
  const failedStepIds: string[] = [];

  if (commands.length === 0) {
    return {
      workspaceRoot,
      packageManager,
      passed: !options.failOnMissingChecks,
      reason: "no-checks-detected",
      startedAt: new Date(startedAt).toISOString(),
      durationMs: Date.now() - startedAt,
      steps,
      failedStepIds,
    };
  }

  // Fresh worktrees contain no node_modules; install once so checks can actually run.
  let installStep: SelfCheckStepResult | undefined;
  if (
    options.autoInstall !== false &&
    packageManager &&
    needsInstall(workspaceRoot) &&
    !(options.signal?.aborted ?? false)
  ) {
    const command = installCommandFor(packageManager);
    const raw = await execCommand({
      command,
      cwd: workspaceRoot,
      timeoutMs,
      signal: options.signal,
      env,
    });
    installStep = {
      id: "install",
      command,
      passed: raw.exitCode === 0 && !raw.timedOut,
      optional: false,
      skipped: false,
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
      timedOut: raw.timedOut,
      aborted: raw.aborted,
      output: previewOutput(raw.output, outputMaxChars),
    };
    if (!installStep.passed) {
      failedStepIds.push("install");
      return {
        workspaceRoot,
        packageManager,
        passed: false,
        reason: "checks-failed",
        startedAt: new Date(startedAt).toISOString(),
        durationMs: Date.now() - startedAt,
        steps: [
          { ...installStep },
          ...commands.map((c) => ({
            id: c.id,
            command: c.command,
            passed: false,
            optional: Boolean(c.optional),
            skipped: true,
            skipReason: "dependency installation failed",
            exitCode: null,
            durationMs: 0,
            timedOut: false,
            aborted: false,
            output: "",
          })),
        ],
        installStep,
        failedStepIds,
      };
    }
  }

  let stopEarly = false;

  for (const check of commands) {
    const optional = Boolean(check.optional);

    if (stopEarly || (options.signal?.aborted ?? false)) {
      steps.push({
        id: check.id,
        command: check.command,
        passed: false,
        optional,
        skipped: true,
        skipReason: stopEarly ? "skipped after earlier failure" : "aborted",
        exitCode: null,
        durationMs: 0,
        timedOut: false,
        aborted: options.signal?.aborted ?? false,
        output: "",
      });
      continue;
    }

    const raw = await execCommand({
      command: check.command,
      cwd: workspaceRoot,
      timeoutMs: check.timeoutMs ?? timeoutMs,
      signal: options.signal,
      env,
    });

    const passed = raw.exitCode === 0 && !raw.timedOut && !raw.aborted;
    steps.push({
      id: check.id,
      command: check.command,
      passed,
      optional,
      skipped: false,
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
      timedOut: raw.timedOut,
      aborted: raw.aborted,
      output: previewOutput(raw.output, outputMaxChars),
    });

    if (!passed) {
      if (!optional) failedStepIds.push(check.id);
      if (!optional && options.stopOnFirstFailure) stopEarly = true;
    }
  }

  return {
    workspaceRoot,
    packageManager,
    passed: failedStepIds.length === 0,
    reason: failedStepIds.length === 0 ? "checks-passed" : "checks-failed",
    startedAt: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
    steps,
    ...(installStep ? { installStep } : {}),
    failedStepIds,
  };
}

function formatStepLine(step: SelfCheckStepResult): string {
  const seconds = (step.durationMs / 1000).toFixed(1);
  const tag = step.optional ? " [optional]" : "";
  if (step.skipped) {
    return `- SKIP ${step.id}${tag} (${step.skipReason ?? "skipped"})`;
  }
  if (step.timedOut) return `- TIMEOUT ${step.id}${tag} after ${seconds}s`;
  if (step.aborted) return `- ABORTED ${step.id}${tag} after ${seconds}s`;
  const mark = step.passed ? "PASS" : "FAIL";
  const code = step.exitCode === null ? "no exit code" : `exit ${step.exitCode}`;
  return `- ${mark} ${step.id}${tag} (${code}, ${seconds}s)`;
}

/** Renders a report as compact text suitable for handing back to a model. */
export function formatSelfCheckReport(report: SelfCheckReport): string {
  const verdict = report.passed ? "PASSED" : "FAILED";
  const lines: string[] = [`Self-check ${verdict} — ${report.reason}`, ""];

  if (report.reason === "no-checks-detected") {
    lines.push(
      "No checks detected: package.json has no typecheck/lint/test scripts and no selfCheck.commands are configured.",
      "Configure `selfCheck.commands` in .acode/config.json to enable verification.",
    );
    return lines.join("\n");
  }

  if (report.installStep) lines.push(formatStepLine(report.installStep));
  for (const step of report.steps) lines.push(formatStepLine(step));

  const failing = report.steps.filter((s) => !s.skipped && !s.passed);
  if (failing.length > 0) {
    for (const step of failing) {
      lines.push("", `### ${step.id}: ${step.command}`);
      lines.push(step.output.trim() ? step.output.trim() : "(no output captured)");
    }
  }

  return lines.join("\n");
}

const SelfCheckParams = z.object({
  only: z
    .array(z.string())
    .optional()
    .describe('Run only these check ids, e.g. ["typecheck"]. Omit to run the full suite.'),
  skipInstall: z
    .boolean()
    .optional()
    .describe("Skip automatic dependency installation when node_modules is missing."),
});

/**
 * Registers the `selfcheck` tool so the agent can verify its own changes instead of
 * guessing whether they broke the build.
 */
export function createSelfCheckTools(config: SelfCheckConfig): ToolDefinition[] {
  const tool: ToolDefinition<typeof SelfCheckParams> = {
    name: "selfcheck",
    description:
      "Run the workspace verification suite (typecheck / lint / test, auto-detected from package.json or configured in selfCheck.commands) and return a structured PASS/FAIL verdict with failing output. Use after making changes to confirm they are correct.",
    category: "execute",
    group: "quality",
    parameters: SelfCheckParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof SelfCheckParams>;
      if (!config.enabled) {
        return {
          content: "Self-check is disabled (selfCheck.enabled = false).",
          isError: true,
        };
      }

      const report = await runSelfCheck({
        workspaceRoot: ctx.workspaceRoot,
        commands: config.commands,
        timeoutMs: config.timeoutMs,
        autoInstall: config.autoInstall && !args.skipInstall,
        stopOnFirstFailure: config.stopOnFirstFailure,
        failOnMissingChecks: config.failOnMissingChecks,
        only: args.only,
        signal: ctx.signal,
      });

      return {
        content: formatSelfCheckReport(report),
        isError: !report.passed,
        details: {
          passed: report.passed,
          reason: report.reason,
          failedStepIds: report.failedStepIds,
          durationMs: report.durationMs,
          packageManager: report.packageManager,
        },
      };
    },
  };

  return [tool];
}
