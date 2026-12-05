import { describe, expect, it } from "vitest";
import { resolveHostShell, wrapCommandWithSandbox } from "../src/core/sandbox.js";

describe("resolveHostShell & Windows native shell support", () => {
  it("uses bash -lc on Linux/macOS", () => {
    const spec = resolveHostShell("echo hi", { platform: "linux", env: {} });
    expect(spec).toEqual({ file: "bash", args: ["-lc", "echo hi"], kind: "bash" });
  });

  it("prefers Git Bash on Windows and never invokes WSL System32 bash.exe", () => {
    const existing = new Set([
      "C:\\Windows\\System32\\bash.exe",
      "C:\\Program Files\\Git\\bin\\bash.exe",
    ]);
    const spec = wrapCommandWithSandbox("git status", "F:\\acode", undefined, {
      platform: "win32",
      env: {
        ProgramFiles: "C:\\Program Files",
        PATH: "C:\\Windows\\System32;C:\\Program Files\\Git\\bin",
      },
      fileExists: (p) => existing.has(p),
      hasBinary: () => false,
    });

    expect(spec.backend).toBe("none");
    expect(spec.file).toBe("C:\\Program Files\\Git\\bin\\bash.exe");
    expect(spec.args).toEqual(["-c", "git status"]);
  });

  it("falls back to pwsh or powershell.exe on Windows when Git Bash is absent", () => {
    const withPwsh = resolveHostShell("Get-ChildItem", {
      platform: "win32",
      env: { PATH: "C:\\Windows\\System32" },
      fileExists: (p) => p === "C:\\Windows\\System32\\bash.exe",
      hasBinary: (name) => name === "pwsh",
    });
    expect(withPwsh).toEqual({
      file: "pwsh",
      args: ["-NoLogo", "-NoProfile", "-Command", "Get-ChildItem"],
      kind: "powershell",
    });

    const withWindowsPowershell = resolveHostShell("dir", {
      platform: "win32",
      env: { PATH: "C:\\Windows\\System32" },
      fileExists: (p) => p === "C:\\Windows\\System32\\bash.exe",
      hasBinary: () => false,
    });
    expect(withWindowsPowershell).toEqual({
      file: "powershell.exe",
      args: ["-NoLogo", "-NoProfile", "-Command", "dir"],
      kind: "powershell",
    });
  });

  it("respects ACODE_SHELL override on Windows", () => {
    const ps = resolveHostShell("echo ok", {
      platform: "win32",
      env: { ACODE_SHELL: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
    });
    expect(ps.file).toBe("C:\\Program Files\\PowerShell\\7\\pwsh.exe");
    expect(ps.args).toEqual(["-NoLogo", "-NoProfile", "-Command", "echo ok"]);
    expect(ps.kind).toBe("powershell");

    const cmd = resolveHostShell("echo ok", {
      platform: "win32",
      env: { ACODE_SHELL: "C:\\Windows\\System32\\cmd.exe" },
    });
    expect(cmd.file).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(cmd.args).toEqual(["/d", "/s", "/c", "echo ok"]);
    expect(cmd.kind).toBe("cmd");
  });
});
