import { resolve } from "node:path";
import type { SandboxConfig, SandboxLimitsConfig } from "../../config/types.js";
import {
  buildSanitizedSandboxEnv,
  buildUlimitPrefix,
  type SandboxedSpawnSpec,
  type SandboxProbeEnv,
} from "./common.js";

function escapeSbplString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Builds a minimal macOS Seatbelt (SBPL) policy allowing reads, restricting writes to
 * workspace + temp directories, and optionally blocking outbound network access.
 */
export function buildSeatbeltProfile(workspaceRoot: string, config?: SandboxConfig): string {
  const writableRoots = [
    resolve(workspaceRoot),
    "/tmp",
    "/private/tmp",
    "/var/folders",
    "/private/var/folders",
    ...(config?.extraWritablePaths ?? []).map((p) => resolve(workspaceRoot, p)),
  ];

  const writeRules = writableRoots
    .map((dir) => `  (subpath "${escapeSbplString(dir)}")`)
    .join("\n");

  const rules = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    "(allow file-write*",
    '  (literal "/dev/null")',
    '  (literal "/dev/tty")',
    writeRules,
    ")",
  ];

  if (!config?.allowNetwork) {
    rules.push("(deny network-outbound)");
  }

  return rules.join("\n");
}

export function wrapWithMacosSeatbelt(params: {
  command: string;
  absWorkspace: string;
  config?: SandboxConfig;
  limits: SandboxLimitsConfig;
  probe: SandboxProbeEnv;
}): SandboxedSpawnSpec {
  const { command, absWorkspace, config, limits, probe } = params;
  const sanitizedEnv = buildSanitizedSandboxEnv(probe.env ?? process.env);
  const profile = buildSeatbeltProfile(absWorkspace, config);
  const guardedCommand = `${buildUlimitPrefix(limits)}${command}`;
  return {
    file: "sandbox-exec",
    args: ["-p", profile, "bash", "-lc", guardedCommand],
    backend: "seatbelt",
    env: sanitizedEnv,
  };
}
