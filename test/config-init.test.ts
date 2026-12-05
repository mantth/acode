import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { initConfig } from "../src/config/init.js";
import { loadConfig } from "../src/config/loader.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "acode-init-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("initConfig & `acode init`", () => {
  it("creates .acode/config.json in workspace and is loadable by loadConfig", () => {
    const dir = makeTempDir();
    const res = initConfig({
      workspaceRoot: dir,
      provider: "deepseek",
      locale: "zh",
      permissionMode: "auto-edit",
    });

    expect(res.created).toBe(true);
    expect(res.overwritten).toBe(false);
    expect(res.filePath).toBe(join(dir, ".acode", "config.json"));
    expect(existsSync(res.filePath)).toBe(true);

    const raw = JSON.parse(readFileSync(res.filePath, "utf8")) as Record<string, unknown>;
    expect(raw.defaultProvider).toBe("deepseek");
    expect(raw.defaultModel).toBe("deepseek-chat");
    expect(raw.locale).toBe("zh");
    expect(raw.permissionMode).toBe("auto-edit");

    const loaded = loadConfig({ workspaceRoot: dir, homeDir: join(dir, "home"), env: {} });
    expect(loaded.defaultProvider).toBe("deepseek");
    expect(loaded.defaultModel).toBe("deepseek-chat");
    expect(loaded.locale).toBe("zh");
    expect(loaded.permissionMode).toBe("auto-edit");
  });

  it("does not overwrite existing config.json unless force is true", () => {
    const dir = makeTempDir();
    const first = initConfig({ workspaceRoot: dir, provider: "openai" });
    expect(first.created).toBe(true);

    const second = initConfig({ workspaceRoot: dir, provider: "anthropic" });
    expect(second.created).toBe(false);
    expect(second.overwritten).toBe(false);
    const afterSkip = JSON.parse(readFileSync(first.filePath, "utf8")) as Record<string, unknown>;
    expect(afterSkip.defaultProvider).toBe("openai");

    const third = initConfig({ workspaceRoot: dir, provider: "anthropic", force: true });
    expect(third.created).toBe(false);
    expect(third.overwritten).toBe(true);
    const afterForce = JSON.parse(readFileSync(first.filePath, "utf8")) as Record<string, unknown>;
    expect(afterForce.defaultProvider).toBe("anthropic");
    expect(afterForce.defaultModel).toBe("claude-sonnet-4-20250514");
  });

  it("supports global config creation via homeDir and CLI `init` subcommand", async () => {
    const dir = makeTempDir();
    const home = join(dir, "custom-home");
    const globalRes = initConfig({ global: true, homeDir: home, provider: "ollama" });
    expect(globalRes.created).toBe(true);
    expect(globalRes.filePath).toBe(join(home, "config.json"));

    const cliWorkspace = join(dir, "ws");
    await runCli(["init", "--cwd", cliWorkspace, "--provider", "gemini", "--lang", "zh"]);
    const createdPath = join(cliWorkspace, ".acode", "config.json");
    expect(existsSync(createdPath)).toBe(true);
    const parsed = JSON.parse(readFileSync(createdPath, "utf8")) as Record<string, unknown>;
    expect(parsed.defaultProvider).toBe("gemini");
    expect(parsed.defaultModel).toBe("gemini-2.5-pro");
    expect(parsed.locale).toBe("zh");
  });
});
