import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SandboxConfig, SandboxLimitsConfig } from "../../config/types.js";
import {
  buildSanitizedSandboxEnv,
  buildUlimitPrefix,
  defaultHasBinary,
  type SandboxedSpawnSpec,
  type SandboxProbeEnv,
} from "./common.js";

let systemdUserScopeCache: boolean | undefined;

export function defaultHasSystemdUserScope(): boolean {
  if (systemdUserScopeCache !== undefined) return systemdUserScopeCache;
  if (process.platform !== "linux" || !defaultHasBinary("systemd-run")) {
    systemdUserScopeCache = false;
    return false;
  }
  const check = spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--", "true"], {
    stdio: "ignore",
    timeout: 3000,
  });
  systemdUserScopeCache = check.status === 0;
  return systemdUserScopeCache;
}

// High-risk Linux syscalls blocked inside bwrap via cBPF seccomp filter (SECCOMP_RET_ERRNO | EPERM)
const BLOCKED_SYSCALLS_X64 = [
  101, // ptrace
  103, // syslog
  155, // pivot_root
  161, // chroot
  163, // acct
  165, // mount
  166, // umount2
  167, // swapon
  168, // swapoff
  169, // reboot
  175, // init_module
  176, // delete_module
  179, // quotactl
  246, // kexec_load
  248, // add_key
  249, // request_key
  250, // keyctl
  272, // unshare
  298, // perf_event_open
  304, // open_by_handle_at
  308, // setns
  310, // process_vm_readv
  311, // process_vm_writev
  313, // finit_module
  320, // kexec_file_load
  321, // bpf
  323, // userfaultfd
  425, // io_uring_setup
  426, // io_uring_enter
  427, // io_uring_register
  428, // open_tree
  429, // move_mount
  430, // fsopen
  431, // fsconfig
  432, // fsmount
  433, // fspick
  442, // mount_setattr
] as const;

const BLOCKED_SYSCALLS_ARM64 = [
  39, // umount2
  40, // mount
  41, // pivot_root
  51, // chroot
  60, // quotactl
  89, // acct
  97, // unshare
  104, // kexec_load
  105, // init_module
  106, // delete_module
  116, // syslog
  117, // ptrace
  142, // reboot
  217, // add_key
  218, // request_key
  219, // keyctl
  224, // swapon
  225, // swapoff
  241, // perf_event_open
  265, // open_by_handle_at
  268, // setns
  270, // process_vm_readv
  271, // process_vm_writev
  273, // finit_module
  280, // bpf
  282, // userfaultfd
  294, // kexec_file_load
  425, // io_uring_setup
  426, // io_uring_enter
  427, // io_uring_register
  428, // open_tree
  429, // move_mount
  430, // fsopen
  431, // fsconfig
  432, // fsmount
  433, // fspick
  442, // mount_setattr
] as const;

/**
 * Compiles a minimal Linux cBPF seccomp filter (struct sock_filter[]) that blocks
 * high-risk kernel syscalls with EPERM and rejects non-native syscall ABIs (e.g. i386 on x64).
 */
export function buildSeccompFilterBpf(arch: string = process.arch): Buffer | null {
  let auditArch: number;
  let blocked: readonly number[];
  if (arch === "x64") {
    auditArch = 0xc000003e; // AUDIT_ARCH_X86_64
    blocked = BLOCKED_SYSCALLS_X64;
  } else if (arch === "arm64") {
    auditArch = 0xc00000b7; // AUDIT_ARCH_AARCH64
    blocked = BLOCKED_SYSCALLS_ARM64;
  } else {
    return null;
  }

  const BPF_LD_W_ABS = 0x20;
  const BPF_JMP_JEQ_K = 0x15;
  const BPF_RET_K = 0x06;
  const SECCOMP_RET_ALLOW = 0x7fff0000;
  const SECCOMP_RET_EPERM = 0x00050001; // SECCOMP_RET_ERRNO | EPERM(1)

  const instructions: Array<[number, number, number, number]> = [
    [BPF_LD_W_ABS, 0, 0, 4], // load seccomp_data.arch
    [BPF_JMP_JEQ_K, 1, 0, auditArch], // if arch == native, skip EPERM
    [BPF_RET_K, 0, 0, SECCOMP_RET_EPERM], // reject foreign ABI
    [BPF_LD_W_ABS, 0, 0, 0], // load seccomp_data.nr
  ];

  const n = blocked.length;
  for (let i = 0; i < n; i++) {
    const nr = blocked[i] ?? 0;
    instructions.push([BPF_JMP_JEQ_K, n - i, 0, nr]);
  }
  instructions.push([BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW]);
  instructions.push([BPF_RET_K, 0, 0, SECCOMP_RET_EPERM]);

  const buf = Buffer.alloc(instructions.length * 8);
  for (let i = 0; i < instructions.length; i++) {
    const inst = instructions[i];
    if (!inst) continue;
    const offset = i * 8;
    buf.writeUInt16LE(inst[0], offset);
    buf.writeUInt8(inst[1], offset + 2);
    buf.writeUInt8(inst[2], offset + 3);
    buf.writeUInt32LE(inst[3] >>> 0, offset + 4);
  }
  return buf;
}

/**
 * Opens a read-only file descriptor containing the compiled cBPF seccomp filter
 * for passing to `bwrap --seccomp 3`. Caller must close the FD after `spawn()`.
 */
export function openSeccompFilterFd(bpf: Buffer): number {
  const filterPath = join(tmpdir(), `acode-seccomp-${process.arch}-v1.bpf`);
  if (!existsSync(filterPath)) {
    writeFileSync(filterPath, bpf, { mode: 0o600 });
  }
  return openSync(filterPath, "r");
}

export function closeFdSafely(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    closeSync(fd);
  } catch {
    // ignore already-closed fd
  }
}

export function wrapWithLinuxBwrap(params: {
  command: string;
  absWorkspace: string;
  config?: SandboxConfig;
  limits: SandboxLimitsConfig;
  probe: SandboxProbeEnv;
}): SandboxedSpawnSpec {
  const { command, absWorkspace, config, limits, probe } = params;
  const userHome = resolve(probe.homeDir ?? homedir());
  const sanitizedEnv = buildSanitizedSandboxEnv(probe.env ?? process.env);
  const seccompBpf = buildSeccompFilterBpf(probe.arch ?? process.arch) ?? undefined;
  const shmSizeMb = limits.tmpfsSizeMb > 0 ? Math.min(64, limits.tmpfsSizeMb) : 64;

  const bwrapArgs: string[] = [
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--size",
    String(shmSizeMb * 1024 * 1024),
    "--tmpfs",
    "/dev/shm",
    "--proc",
    "/proc",
  ];

  if (limits.tmpfsSizeMb > 0) {
    bwrapArgs.push("--size", String(limits.tmpfsSizeMb * 1024 * 1024));
  }
  bwrapArgs.push("--tmpfs", "/tmp");

  // Mask host home directory so secrets (~/.ssh, ~/.aws, ~/.acode, ~/.bash_history, etc.)
  // are unreadable inside the sandbox; only the workspace (and explicit extra paths) are bound back.
  if (absWorkspace !== userHome) {
    // Cap masked home tmpfs to 16 MB to prevent tmpfs memory exhaustion
    bwrapArgs.push("--size", String(16 * 1024 * 1024), "--tmpfs", userHome);
  }

  bwrapArgs.push(
    "--bind",
    absWorkspace,
    absWorkspace,
    "--chdir",
    absWorkspace,
    "--unshare-user",
    "--disable-userns",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--cap-drop",
    "ALL",
    "--new-session",
    "--die-with-parent",
    "--clearenv",
  );

  if (seccompBpf) {
    bwrapArgs.push("--seccomp", "3");
  }

  for (const [k, v] of Object.entries(sanitizedEnv)) {
    bwrapArgs.push("--setenv", k, v);
  }

  for (const roPath of config?.extraReadOnlyPaths ?? []) {
    const abs = resolve(absWorkspace, roPath);
    bwrapArgs.push("--ro-bind", abs, abs);
  }
  for (const rwPath of config?.extraWritablePaths ?? []) {
    const abs = resolve(absWorkspace, rwPath);
    bwrapArgs.push("--bind", abs, abs);
  }
  if (!config?.allowNetwork) {
    bwrapArgs.push("--unshare-net");
  }
  const guardedCommand = `${buildUlimitPrefix(limits)}${command}`;
  bwrapArgs.push("--", "bash", "-lc", guardedCommand);

  // Wrap with systemd-run --user --scope when available to enforce real cgroup v2 aggregate limits
  const useSystemdScope = (probe.hasSystemdUserScope ?? defaultHasSystemdUserScope)();
  if (useSystemdScope) {
    const sdArgs: string[] = ["--user", "--scope", "--quiet"];
    if (limits.memoryMb > 0) {
      sdArgs.push("-p", `MemoryMax=${limits.memoryMb}M`, "-p", "MemorySwapMax=0");
    }
    if (limits.maxPids > 0) {
      sdArgs.push("-p", `TasksMax=${limits.maxPids}`);
    }
    if (limits.dockerCpus > 0) {
      sdArgs.push("-p", `CPUQuota=${Math.max(1, Math.round(limits.dockerCpus * 100))}%`);
    }
    sdArgs.push("--", "bwrap", ...bwrapArgs);
    // Note: systemd-run needs DBUS_SESSION_BUS_ADDRESS / XDG_RUNTIME_DIR in its own outer env to talk to user systemd;
    // bwrap's --clearenv + --setenv still strips everything before the sandboxed command runs.
    const sdEnv: Record<string, string> = { ...sanitizedEnv };
    const srcEnv = probe.env ?? process.env;
    if (srcEnv.XDG_RUNTIME_DIR) sdEnv.XDG_RUNTIME_DIR = srcEnv.XDG_RUNTIME_DIR;
    if (srcEnv.DBUS_SESSION_BUS_ADDRESS) {
      sdEnv.DBUS_SESSION_BUS_ADDRESS = srcEnv.DBUS_SESSION_BUS_ADDRESS;
    }
    return { file: "systemd-run", args: sdArgs, backend: "bwrap", env: sdEnv, seccompBpf };
  }

  return { file: "bwrap", args: bwrapArgs, backend: "bwrap", env: sanitizedEnv, seccompBpf };
}
