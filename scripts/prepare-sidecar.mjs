import { execSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

function detectTargetTriple() {
  const fromEnv = process.env.TAURI_ENV_TARGET_TRIPLE?.trim();
  if (fromEnv) return fromEnv;

  try {
    const out = execSync("rustc -vV", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const match = /^host:\s*(\S+)/m.exec(out);
    if (match?.[1]) return match[1];
  } catch {
    // Fall back to Node platform/arch mapping
  }

  const map = {
    "linux-x64": "x86_64-unknown-linux-gnu",
    "linux-arm64": "aarch64-unknown-linux-gnu",
    "darwin-x64": "x86_64-apple-darwin",
    "darwin-arm64": "aarch64-apple-darwin",
    "win32-x64": "x86_64-pc-windows-msvc",
    "win32-arm64": "aarch64-pc-windows-msvc",
  };
  const key = `${process.platform}-${process.arch}`;
  const triple = map[key];
  if (!triple) {
    throw new Error(`Unsupported platform/arch for sidecar target triple: ${key}`);
  }
  return triple;
}

const triple = detectTargetTriple();
const isWindowsTarget = triple.includes("windows");
const sourceNode = process.env.ACODE_SIDECAR_NODE_BIN?.trim() || process.execPath;

if (!existsSync(sourceNode)) {
  throw new Error(`Source Node binary not found: ${sourceNode}`);
}

const binariesDir = join(repoRoot, "src-tauri", "binaries");
mkdirSync(binariesDir, { recursive: true });

const destPath = join(binariesDir, `node-${triple}${isWindowsTarget ? ".exe" : ""}`);

const srcStat = statSync(sourceNode);
const needsCopy =
  !existsSync(destPath) ||
  statSync(destPath).size !== srcStat.size ||
  statSync(destPath).mtimeMs < srcStat.mtimeMs;

if (needsCopy) {
  copyFileSync(sourceNode, destPath);
  if (!isWindowsTarget) {
    chmodSync(destPath, 0o755);
  }
  console.log(
    `[sidecar] Prepared Node sidecar: ${destPath} (${(srcStat.size / 1024 / 1024).toFixed(1)} MB)`,
  );
} else {
  console.log(`[sidecar] Node sidecar up to date: ${destPath}`);
}
