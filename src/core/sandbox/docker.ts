import { resolve } from "node:path";
import type { SandboxConfig, SandboxLimitsConfig } from "../../config/types.js";
import {
  buildSanitizedSandboxEnv,
  type SandboxedSpawnSpec,
  type SandboxProbeEnv,
} from "./common.js";

export function wrapWithDocker(params: {
  command: string;
  absWorkspace: string;
  config?: SandboxConfig;
  limits: SandboxLimitsConfig;
  probe: SandboxProbeEnv;
}): SandboxedSpawnSpec {
  const { command, absWorkspace, config, limits, probe } = params;
  const sanitizedEnv = buildSanitizedSandboxEnv(probe.env ?? process.env);
  const image = config?.dockerImage?.trim() || "node:22-slim";
  const args: string[] = [
    "run",
    "--rm",
    "-i",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
  ];
  if (limits.memoryMb > 0) {
    args.push(`--memory=${limits.memoryMb}m`, `--memory-swap=${limits.memoryMb}m`);
  }
  if (limits.dockerCpus > 0) {
    args.push(`--cpus=${limits.dockerCpus}`);
  }
  if (limits.maxPids > 0) {
    args.push(`--pids-limit=${limits.maxPids}`);
  }
  if (limits.cpuSeconds > 0) {
    args.push("--ulimit", `cpu=${limits.cpuSeconds}:${limits.cpuSeconds}`);
  }
  if (limits.maxFileSizeMb > 0) {
    const bytes = limits.maxFileSizeMb * 1024 * 1024;
    args.push("--ulimit", `fsize=${bytes}:${bytes}`);
  }
  if (limits.maxOpenFiles > 0) {
    args.push("--ulimit", `nofile=${limits.maxOpenFiles}:${limits.maxOpenFiles}`);
  }
  if (limits.tmpfsSizeMb > 0) {
    args.push("--tmpfs", `/tmp:rw,noexec,nosuid,size=${limits.tmpfsSizeMb}m`);
  }
  args.push("-v", `${absWorkspace}:${absWorkspace}`, "-w", absWorkspace);
  for (const roPath of config?.extraReadOnlyPaths ?? []) {
    const abs = resolve(absWorkspace, roPath);
    args.push("-v", `${abs}:${abs}:ro`);
  }
  for (const rwPath of config?.extraWritablePaths ?? []) {
    const abs = resolve(absWorkspace, rwPath);
    args.push("-v", `${abs}:${abs}`);
  }
  if (!config?.allowNetwork) {
    args.push("--network", "none");
  }
  args.push(image, "bash", "-lc", command);
  return { file: "docker", args, backend: "docker", env: sanitizedEnv };
}
