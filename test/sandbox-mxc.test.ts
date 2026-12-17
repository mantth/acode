import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type SandboxConfig, SandboxConfigSchema } from "../src/config/types.js";
import {
  acquireMxcVirtualDrive,
  buildMxcEnv,
  buildMxcPolicy,
  cleanPowerShellClixml,
  detectMxcSandboxBlock,
  encodePowerShellCommand,
  MXC_EXEC_FILENAME,
  mergeSandboxReadOnlyPaths,
  mxcExecCandidates,
  resolveMxcExecForConfig,
  resolveMxcExecPath,
  resolveSandboxBackend,
  rewriteMxcVirtualDrivePaths,
  toMxcPath,
  wrapCommandWithSandbox,
} from "../src/core/sandbox.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may hold handles briefly.
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A config whose MXC executor points at a file we control, so discovery stays testable. */
function mxcConfig(execPath: string, overrides: Record<string, unknown> = {}): SandboxConfig {
  return SandboxConfigSchema.parse({ mode: "mxc", mxcExecPath: execPath, ...overrides });
}

describe("Windows MXC sandbox backend", () => {
  describe("executor discovery", () => {
    it("prefers an explicit mxcExecPath over discovery", () => {
      const fake = join(makeTempDir("acode-mxc-bin-"), "wxc-exec.exe");
      writeFileSync(fake, "", "utf8");
      expect(resolveMxcExecForConfig(mxcConfig(fake))).toBe(fake);
    });

    it("ignores an explicit path that does not exist", () => {
      const missing = join(makeTempDir("acode-mxc-miss-"), "nope.exe");
      expect(resolveMxcExecForConfig(mxcConfig(missing))).toBeUndefined();
    });

    it("reads ACODE_MXC_EXEC and searches node_modules for the SDK layout", () => {
      const dir = makeTempDir("acode-mxc-env-");
      const sdkBin = join(dir, "node_modules", "@microsoft", "mxc-sdk", "bin", "x64");
      const { mkdirSync } = require("node:fs") as typeof import("node:fs");
      mkdirSync(sdkBin, { recursive: true });
      const exe = join(sdkBin, "wxc-exec.exe");
      writeFileSync(exe, "", "utf8");

      // Explicit env override wins.
      expect(resolveMxcExecPath({ platform: "win32", env: { ACODE_MXC_EXEC: exe } })).toBe(exe);

      // Discovery via injected fileExists (the real search roots are machine-specific).
      expect(
        resolveMxcExecPath({
          platform: "win32",
          arch: "x64",
          env: {},
          fileExists: (candidate) => candidate.endsWith(join("bin", "x64", "wxc-exec.exe")),
        }),
      ).toContain(join("bin", "x64", "wxc-exec.exe"));
    });

    it("never resolves outside Windows", () => {
      expect(resolveMxcExecPath({ platform: "linux", env: {} })).toBeUndefined();
      expect(resolveMxcExecPath({ platform: "darwin", env: {} })).toBeUndefined();
    });
  });

  describe("backend selection", () => {
    const exe = "C:\\fake\\wxc-exec.exe";

    it("selects mxc in auto mode on Windows when the executor exists", () => {
      const config = SandboxConfigSchema.parse({ mode: "auto" });
      const backend = resolveSandboxBackend(
        { ...config, mxcExecPath: exe },
        { platform: "win32", fileExists: (p) => p === exe, hasBinary: () => true },
      );
      expect(backend).toBe("mxc");
    });

    it("prefers mxc over docker in auto mode", () => {
      const config = SandboxConfigSchema.parse({ mode: "auto" });
      const backend = resolveSandboxBackend(
        { ...config, mxcExecPath: exe },
        {
          platform: "win32",
          fileExists: (p) => p === exe,
          // docker is present, yet MXC should still win.
          hasBinary: (name) => name === "docker",
        },
      );
      expect(backend).toBe("mxc");
    });

    it("falls through to docker when MXC is not installed", () => {
      const config = SandboxConfigSchema.parse({ mode: "auto" });
      const backend = resolveSandboxBackend(config, {
        platform: "win32",
        fileExists: () => false,
        hasBinary: (name) => name === "docker",
      });
      expect(backend).toBe("docker");
    });

    it("fails closed when mode is mxc but the executor is missing", () => {
      const config = SandboxConfigSchema.parse({ mode: "mxc" });
      expect(() =>
        resolveSandboxBackend(config, { platform: "win32", fileExists: () => false }),
      ).toThrow(/requires Windows and the MXC SDK/);
      // failClosed: false degrades instead of throwing.
      const relaxed = SandboxConfigSchema.parse({ mode: "mxc", failClosed: false });
      expect(resolveSandboxBackend(relaxed, { platform: "win32", fileExists: () => false })).toBe(
        "none",
      );
    });
  });

  describe("policy construction", () => {
    it("defaults to pwsh (with readonly install dir) when available, and falls back to powershell.exe", () => {
      const ws = makeTempDir("acode-mxc-pol-");
      const pwshExe = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";

      // When pwsh.exe is installed, MXC uses it and auto-grants its directory read-only
      const policyWithPwsh = buildMxcPolicy({
        command: "Get-ChildItem",
        workspaceRoot: ws,
        probe: {
          platform: "win32",
          env: { ProgramFiles: "C:\\Program Files" },
          fileExists: (p) => p === pwshExe,
          hasBinary: () => false,
        },
      });
      expect((policyWithPwsh.process as { commandLine: string }).commandLine).toBe(
        `"${pwshExe}" -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${encodePowerShellCommand("Get-ChildItem")}`,
      );
      expect((policyWithPwsh.filesystem as { readonlyPaths?: string[] }).readonlyPaths).toContain(
        "C:\\Program Files\\PowerShell\\7",
      );
      expect((policyWithPwsh.ui as { disable: boolean }).disable).toBe(false);

      // When pwsh is absent, falls back cleanly to system powershell.exe
      const policyFallback = buildMxcPolicy({
        command: "echo hi > out.txt",
        workspaceRoot: ws,
        probe: { fileExists: () => false, hasBinary: () => false },
      });
      const proc = policyFallback.process as { commandLine: string; timeout?: number };
      expect(proc.commandLine).toBe(
        `powershell.exe -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${encodePowerShellCommand("echo hi > out.txt")}`,
      );
      expect(proc.timeout).toBeGreaterThan(0);

      // Explicit mxcShell: "powershell" always uses powershell.exe even if pwsh exists
      const policyExplicitPs = buildMxcPolicy({
        command: "echo hi",
        workspaceRoot: ws,
        config: SandboxConfigSchema.parse({ mode: "mxc", mxcShell: "powershell" }),
        probe: { fileExists: (p) => p === pwshExe, hasBinary: () => true },
      });
      expect((policyExplicitPs.process as { commandLine: string }).commandLine).toBe(
        `powershell.exe -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${encodePowerShellCommand("echo hi")}`,
      );
    });

    it("supports mxcShell: 'cmd' for legacy cmd.exe execution", () => {
      const ws = makeTempDir("acode-mxc-cmd-");
      const policy = buildMxcPolicy({
        command: "echo hi > out.txt",
        workspaceRoot: ws,
        config: SandboxConfigSchema.parse({ mode: "mxc", mxcShell: "cmd" }),
      });
      const proc = policy.process as { commandLine: string };
      expect(proc.commandLine).toBe("cmd /c echo hi > out.txt");
    });

    it("supports mxcShell: 'git-bash' and auto-grants Git install root read-only", () => {
      const ws = makeTempDir("acode-mxc-gitbash-");
      const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
      const policy = buildMxcPolicy({
        command: "git status && ls -la",
        workspaceRoot: ws,
        config: SandboxConfigSchema.parse({ mode: "mxc", mxcShell: "git-bash" }),
        probe: {
          platform: "win32",
          env: { ProgramFiles: "C:\\Program Files" },
          fileExists: (p) => p === gitBash,
          hasBinary: () => false,
        },
      });
      const proc = policy.process as { commandLine: string };
      const fsPolicy = policy.filesystem as {
        readonlyPaths?: string[];
        readwritePaths: string[];
      };
      expect(proc.commandLine).toBe(`"${gitBash}" -c "git status && ls -la"`);
      expect(fsPolicy.readonlyPaths).toContain("C:\\Program Files\\Git");
    });

    it("grants the workspace write access without also marking it readonly", () => {
      const ws = makeTempDir("acode-mxc-pol2-");
      const policy = buildMxcPolicy({ command: "x", workspaceRoot: ws });
      const fsPolicy = policy.filesystem as {
        readonlyPaths?: string[];
        readwritePaths: string[];
      };
      // A path listed in both is treated as readonly and silently breaks every write.
      expect(fsPolicy.readwritePaths).toHaveLength(1);
      expect(fsPolicy.readonlyPaths).toBeUndefined();
    });

    it("includes extra writable and readonly roots", () => {
      const ws = makeTempDir("acode-mxc-pol3-");
      const out = makeTempDir("acode-mxc-out-");
      const ro = makeTempDir("acode-mxc-ro-");
      const policy = buildMxcPolicy({
        command: "x",
        workspaceRoot: ws,
        config: SandboxConfigSchema.parse({
          mode: "mxc",
          extraWritablePaths: [out],
          extraReadOnlyPaths: [ro],
        }),
      });
      const fsPolicy = policy.filesystem as {
        readonlyPaths?: string[];
        readwritePaths: string[];
      };
      expect(
        fsPolicy.readwritePaths.some((p) => p.endsWith(out.split(/[\\/]/).pop() as string)),
      ).toBe(true);
      expect(fsPolicy.readonlyPaths?.[0]).toContain(ro.split(/[\\/]/).pop() as string);
    });

    it("auto-allows existing Windows PATH tool dirs read-only and merges external whitelist", () => {
      const ws = "F:\\acode";
      const existing = new Set([
        "C:\\Program Files\\nodejs",
        "C:\\Users\\dev\\AppData\\Local\\Volta\\bin",
        "C:\\Program Files\\Git\\cmd",
        "D:\\tools\\custom",
      ]);

      const merged = mergeSandboxReadOnlyPaths(SandboxConfigSchema.parse({ mode: "mxc" }), [
        "D:\\tools\\custom",
      ]);
      const policy = buildMxcPolicy({
        command: "node -v",
        workspaceRoot: ws,
        config: merged,
        probe: {
          platform: "win32",
          env: {
            PATH: "C:\\Windows\\System32;C:\\Program Files\\nodejs;C:\\Users\\dev\\AppData\\Local\\Volta\\bin;C:\\Program Files\\Git\\cmd;F:\\acode",
          },
          fileExists: (p) => existing.has(p),
          hasBinary: () => false,
        },
      });
      const fsPolicy = policy.filesystem as {
        readonlyPaths?: string[];
        readwritePaths: string[];
      };
      expect(fsPolicy.readonlyPaths).toContain("C:\\Program Files\\nodejs");
      expect(fsPolicy.readonlyPaths).toContain("C:\\Users\\dev\\AppData\\Local\\Volta\\bin");
      expect(fsPolicy.readonlyPaths).toContain("C:\\Users\\dev\\AppData\\Local\\Volta");
      expect(fsPolicy.readonlyPaths).toContain("C:\\Program Files\\Git");
      expect(fsPolicy.readonlyPaths).toContain("D:\\tools\\custom");
      // Workspace root must NEVER be downgraded into readonlyPaths
      expect(fsPolicy.readonlyPaths).not.toContain("F:\\acode");

      // When mxcAllowPathReadOnly is false, PATH dirs are excluded and only explicit whitelist remains
      const strict = mergeSandboxReadOnlyPaths(
        SandboxConfigSchema.parse({ mode: "mxc", mxcAllowPathReadOnly: false }),
        ["D:\\tools\\custom"],
      );
      const strictPolicy = buildMxcPolicy({
        command: "node -v",
        workspaceRoot: ws,
        config: strict,
        probe: {
          platform: "win32",
          env: { PATH: "C:\\Program Files\\nodejs" },
          fileExists: (p) => existing.has(p),
          hasBinary: () => false,
        },
      });
      const strictFs = strictPolicy.filesystem as { readonlyPaths?: string[] };
      expect(strictFs.readonlyPaths).toEqual(["D:\\tools\\custom"]);
    });

    it("denies network egress by default and allows it only when configured", () => {
      const ws = makeTempDir("acode-mxc-net-");
      const denied = buildMxcPolicy({ command: "x", workspaceRoot: ws });
      expect((denied.network as { egress: { default: string } }).egress.default).toBe("deny");

      const allowed = buildMxcPolicy({
        command: "x",
        workspaceRoot: ws,
        config: SandboxConfigSchema.parse({ mode: "mxc", allowNetwork: true }),
      });
      expect((allowed.network as { egress: { default: string } }).egress.default).toBe("allow");
    });

    it("normalizes paths for the policy document", () => {
      expect(toMxcPath("C:/Users/x/project")).toBe("C:\\Users\\x\\project");
    });
  });

  describe("spawn spec", () => {
    it("passes the policy inline as base64 and takes no lifecycle flags", () => {
      const ws = makeTempDir("acode-mxc-spec-");
      const exe = join(makeTempDir("acode-mxc-spec-bin-"), "wxc-exec.exe");
      writeFileSync(exe, "", "utf8");

      const spec = wrapCommandWithSandbox("echo hi", ws, mxcConfig(exe), {
        platform: "win32",
        fileExists: (p) => p === exe,
        hasBinary: () => false,
      });

      expect(spec.backend).toBe("mxc");
      expect(spec.file).toBe(exe);
      // A one-shot containment run takes the config and nothing else; `--operation exec`
      // belongs to the lifecycle path and is rejected for `containment: "process"`.
      expect(spec.args).toEqual(["--config-base64", expect.any(String)]);
      expect(spec.args.join(" ")).not.toContain("--operation");

      const decoded = JSON.parse(
        Buffer.from(spec.args[1] as string, "base64").toString("utf8"),
      ) as {
        version: string;
        containment: string;
        process: { commandLine: string };
      };
      expect(decoded.version).toBe("1.0.0");
      expect(decoded.containment).toBe("process");
      expect(decoded.process.commandLine).toBe(
        `powershell.exe -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${encodePowerShellCommand("echo hi")}`,
      );
    });

    it("unwraps PowerShell CLIXML stderr blocks and strips ANSI escapes", () => {
      const clixml =
        '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">' +
        '<S S="Error">_x001B_[31;1mpython: _x001B_[0mThe term &apos;python&apos; is not recognized._x000D__x000A_</S>' +
        '<S S="Error">Check &lt;PATH&gt; &amp; retry._x000A_</S>' +
        "</Objs>";
      expect(cleanPowerShellClixml(clixml)).toBe(
        "python: The term 'python' is not recognized.\nCheck <PATH> & retry.",
      );
      expect(cleanPowerShellClixml("plain stderr output")).toBe("plain stderr output");
    });

    it("keeps the Windows loader environment while dropping secrets", () => {
      const env = buildMxcEnv({
        SystemRoot: "C:\\Windows",
        ComSpec: "C:\\Windows\\system32\\cmd.exe",
        LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local",
        PATH: "C:\\Windows\\system32",
        OPENAI_API_KEY: "sk-should-not-leak",
        AWS_SECRET_ACCESS_KEY: "also-secret",
      });

      // cmd.exe cannot start without these.
      expect(env.SystemRoot).toBe("C:\\Windows");
      expect(env.ComSpec).toContain("cmd.exe");
      expect(env.LOCALAPPDATA).toBeTruthy();
      // Credentials never reach the contained process.
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain("sk-should-not-leak");
    });
  });
});

describe("MXC optional-install discovery", () => {
  it("searches a predictable manual drop location under ACODE_HOME", () => {
    const home = makeTempDir("acode-mxc-home-");
    const candidates = mxcExecCandidates({
      platform: "win32",
      arch: "x64",
      homeDir: home,
      env: {},
    });
    expect(candidates).toContain(join(home, "bin", MXC_EXEC_FILENAME));
  });

  it("honours ACODE_MXC_EXEC first and de-duplicates candidates", () => {
    const home = makeTempDir("acode-mxc-home2-");
    const explicit = join(home, MXC_EXEC_FILENAME);
    const candidates = mxcExecCandidates({
      platform: "win32",
      arch: "x64",
      homeDir: home,
      env: { ACODE_MXC_EXEC: explicit },
    });
    expect(candidates[0]).toBe(explicit);
    expect(new Set(candidates).size).toBe(candidates.length);
  });

  it("picks the arm64 binary on arm64 hosts", () => {
    const home = makeTempDir("acode-mxc-arm-");
    const candidates = mxcExecCandidates({
      platform: "win32",
      arch: "arm64",
      homeDir: home,
      env: {},
    });
    expect(candidates.some((c) => c.includes(join("bin", "arm64", MXC_EXEC_FILENAME)))).toBe(true);
  });

  it("returns no candidates on non-Windows platforms", () => {
    expect(mxcExecCandidates({ platform: "linux" })).toEqual([]);
    expect(mxcExecCandidates({ platform: "darwin" })).toEqual([]);
  });

  it("explains how to install MXC when the backend is requested but missing", () => {
    const config = SandboxConfigSchema.parse({ mode: "mxc" });
    try {
      resolveSandboxBackend(config, { platform: "win32", fileExists: () => false });
      throw new Error("expected resolveSandboxBackend to throw");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // The guidance must be actionable, not just "missing".
      expect(message).toContain("@microsoft/mxc-sdk");
      expect(message).toContain("mxcExecPath");
      expect(message).toContain(MXC_EXEC_FILENAME);
    }
  });

  it("keeps MXC out of the declared dependencies (it is opt-in)", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    // Declaring it anywhere would make resolvers pull ~119 MB of Windows binaries (plus the
    // koffi/node-pty native deps) into every platform's install.
    expect(pkg.dependencies?.["@microsoft/mxc-sdk"]).toBeUndefined();
    expect(pkg.peerDependencies?.["@microsoft/mxc-sdk"]).toBeUndefined();
    expect(pkg.optionalDependencies?.["@microsoft/mxc-sdk"]).toBeUndefined();
  });

  describe("drive-root protection (env, subst virtual drive, and block detection)", () => {
    it("injects NODE_PRESERVE_SYMLINKS and GIT_CEILING_DIRECTORIES for non-root workspaces", () => {
      const env = buildMxcEnv({ PATH: "C:\\Windows\\System32" }, { workspaceRoot: "F:\\dev" });
      expect(env.NODE_PRESERVE_SYMLINKS).toBe("1");
      expect(env.NODE_PRESERVE_SYMLINKS_MAIN).toBe("1");
      expect(env.GIT_CEILING_DIRECTORIES).toBe("F:\\");

      const rootEnv = buildMxcEnv({ PATH: "C:\\Windows\\System32" }, { workspaceRoot: "Z:\\" });
      expect(rootEnv.GIT_CEILING_DIRECTORIES).toBeUndefined();
    });

    it("maps non-root Windows workspaces via subst virtual drive and cleans up on release", () => {
      const mounted: Array<[string, string]> = [];
      const unmounted: string[] = [];
      const exe = "C:\\fake\\wxc-exec.exe";

      const spec = wrapCommandWithSandbox("node -v", "F:\\dev", mxcConfig(exe), {
        platform: "win32",
        env: { PATH: "C:\\Windows\\System32" },
        fileExists: (p) => p === exe || p === "Z:\\",
        substDrive: (letter, target) => {
          mounted.push([letter, target]);
          return true;
        },
        unsubstDrive: (letter) => {
          unmounted.push(letter);
        },
      });

      // Z:\ already existed, so it picks Y:\
      expect(mounted).toEqual([["Y", "F:\\dev"]]);
      expect(spec.cwd).toBe("Y:\\");
      expect(spec.cleanup).toBeTypeOf("function");

      const policyIdx = spec.args.indexOf("--config-base64");
      const policy = JSON.parse(
        Buffer.from(spec.args[policyIdx + 1] ?? "", "base64").toString("utf8"),
      ) as { filesystem: { readwritePaths: string[] } };
      expect(policy.filesystem.readwritePaths).toContain("Y:\\");
      expect(policy.filesystem.readwritePaths).toContain("F:\\dev");

      spec.cleanup?.();
      spec.cleanup?.(); // idempotent
      expect(unmounted).toEqual(["Y"]);
    });

    it("skips virtual drive when workspace is already a drive root or on non-Windows", () => {
      expect(acquireMxcVirtualDrive("F:\\", { platform: "win32" })).toBeNull();
      expect(acquireMxcVirtualDrive("/home/user/dev", { platform: "linux" })).toBeNull();
    });

    it("honors mxcVirtualDriveLetter preference and falls back when occupied or set to auto", () => {
      const mounted: string[] = [];
      const drive = acquireMxcVirtualDrive(
        "F:\\dev",
        {
          platform: "win32",
          fileExists: () => false,
          substDrive: (letter) => {
            mounted.push(letter);
            return true;
          },
          unsubstDrive: () => {},
        },
        "x:",
      );
      expect(drive?.driveLetter).toBe("X");
      expect(drive?.driveRoot).toBe("X:\\");
      expect(mounted).toEqual(["X"]);
      drive?.cleanup();

      // Occupied preferred letter falls back to first free candidate (Z)
      const fallback = acquireMxcVirtualDrive(
        "F:\\dev",
        {
          platform: "win32",
          fileExists: (p) => p === "X:\\",
          substDrive: () => true,
          unsubstDrive: () => {},
        },
        "X",
      );
      expect(fallback?.driveLetter).toBe("Z");
      fallback?.cleanup();

      // "auto" uses default candidate order (Z)
      const autoDrive = acquireMxcVirtualDrive(
        "F:\\dev",
        {
          platform: "win32",
          fileExists: () => false,
          substDrive: () => true,
          unsubstDrive: () => {},
        },
        "auto",
      );
      expect(autoDrive?.driveLetter).toBe("Z");
      autoDrive?.cleanup();
    });

    it("detects MXC drive-root and DLL-init blocks while ignoring normal command failures", () => {
      expect(
        detectMxcSandboxBlock(
          "Error: EPERM: operation not permitted, scandir 'F:\\'",
          1,
          "F:\\dev",
        ),
      ).toMatchObject({ blocked: true });
      expect(detectMxcSandboxBlock("Access is denied: F:\\", 1, "F:\\dev")).toMatchObject({
        blocked: true,
      });
      expect(detectMxcSandboxBlock("", -1073741502, "F:\\dev")).toMatchObject({ blocked: true });
      expect(detectMxcSandboxBlock("AssertionError: expected 1 to be 2", 1, "F:\\dev")).toEqual({
        blocked: false,
      });
      expect(detectMxcSandboxBlock("EPERM: F:\\", 0, "F:\\dev")).toEqual({ blocked: false });
    });

    it("sets explicit process.cwd, binds tempDir to TEMP/TMP and readwritePaths, and rewrites virtual drive paths in output", () => {
      const exe = "C:\\fake\\wxc-exec.exe";
      const scratch = "C:\\Users\\alice\\.acode\\workspaces\\ws1\\scratch\\sess_1";

      const spec = wrapCommandWithSandbox("pnpm test", "F:\\dev\\app", mxcConfig(exe), {
        platform: "win32",
        env: { PATH: "C:\\Windows\\System32", TEMP: "C:\\Users\\alice\\AppData\\Local\\Temp" },
        tempDir: scratch,
        fileExists: (p) => p === exe,
        substDrive: () => true,
        unsubstDrive: () => {},
      });

      const policyIdx = spec.args.indexOf("--config-base64");
      const policy = JSON.parse(
        Buffer.from(spec.args[policyIdx + 1] ?? "", "base64").toString("utf8"),
      ) as {
        process: { cwd?: string };
        filesystem: { readwritePaths: string[] };
      };

      expect(policy.process.cwd).toBe("Z:\\");
      expect(policy.filesystem.readwritePaths).toContain("Z:\\");
      expect(policy.filesystem.readwritePaths).toContain("F:\\dev\\app");
      expect(policy.filesystem.readwritePaths).toContain(scratch);
      expect(spec.env?.TEMP).toBe(scratch);
      expect(spec.env?.TMP).toBe(scratch);
      expect(spec.env?.TMPDIR).toBe(scratch);
      expect(
        spec.rewriteOutput?.("Wrote Z:\\dist\\out.txt and z:/tmp/a.log (not fooZ:\\bar)"),
      ).toBe("Wrote F:\\dev\\app\\dist\\out.txt and F:/dev/app/tmp/a.log (not fooZ:\\bar)");
      spec.cleanup?.();
    });

    it("disables subst virtual drive under isolation_session and sets process.cwd to workspaceRoot", () => {
      const mounted: string[] = [];
      const exe = "C:\\fake\\wxc-exec.exe";

      const spec = wrapCommandWithSandbox(
        "pnpm test",
        "F:\\dev\\app",
        mxcConfig(exe, { mxcContainment: "isolation_session", mxcVirtualDrive: true }),
        {
          platform: "win32",
          env: { PATH: "C:\\Windows\\System32" },
          fileExists: (p) => p === exe,
          substDrive: (letter) => {
            mounted.push(letter);
            return true;
          },
          unsubstDrive: () => {},
        },
      );

      expect(mounted).toEqual([]);
      expect(spec.cwd).toBeUndefined();
      expect(spec.rewriteOutput).toBeUndefined();

      const policyIdx = spec.args.indexOf("--config-base64");
      const policy = JSON.parse(
        Buffer.from(spec.args[policyIdx + 1] ?? "", "base64").toString("utf8"),
      ) as {
        process: { cwd?: string };
        filesystem: { readwritePaths: string[] };
      };
      expect(policy.process.cwd).toBe("F:\\dev\\app");
      expect(policy.filesystem.readwritePaths).toEqual(["F:\\dev\\app"]);
    });

    it("rewriteMxcVirtualDrivePaths handles backslash, forward slash, and case-insensitive drive letters", () => {
      expect(
        rewriteMxcVirtualDrivePaths(
          "PASS Z:\\test\\a.test.ts\nReport: z:/coverage/index.html",
          "Z",
          "F:\\dev\\repo\\",
        ),
      ).toBe("PASS F:\\dev\\repo\\test\\a.test.ts\nReport: F:/dev/repo/coverage/index.html");
    });
  });
});
