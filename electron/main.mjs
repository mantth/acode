import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, Menu, shell } from "electron";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, "..");

let mainWindow = null;
let backendChild = null;
let backendUrl = "";
let recentStderr = "";
let isQuitting = false;

function findFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", (err) => reject(new Error(`Failed to bind local port: ${err.message}`)));
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to inspect bound local port")));
        return;
      }
      const { port } = addr;
      server.close(() => resolvePort(port));
    });
  });
}

function resolveCliEntry() {
  const custom = process.env.ACODE_CLI_ENTRY?.trim();
  if (custom && existsSync(custom)) {
    return custom;
  }

  const distDirs = app.isPackaged
    ? [join(process.resourcesPath, "dist"), join(repoRoot, "dist"), join(process.cwd(), "dist")]
    : [join(repoRoot, "dist"), join(process.cwd(), "dist"), join(process.resourcesPath, "dist")];

  for (const dir of distDirs) {
    for (const filename of ["desktop-backend.mjs", "cli.js"]) {
      const candidate = join(dir, filename);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }

  throw new Error(
    "Could not locate dist/desktop-backend.mjs or dist/cli.js. Run `pnpm build` first.",
  );
}

function spawnBackend(port) {
  const cliEntry = resolveCliEntry();
  const customNodeBin = process.env.ACODE_NODE_BIN?.trim();
  const command = customNodeBin || process.execPath;

  const args = [cliEntry, "--frontend", "gui", "--host", "127.0.0.1", "--port", String(port)];
  const ws = process.env.ACODE_WORKSPACE?.trim();
  if (ws) {
    args.push("--cwd", ws);
  }

  const env = {
    ...process.env,
    ACODE_DESKTOP: "1",
    ...(customNodeBin ? {} : { ELECTRON_RUN_AS_NODE: "1" }),
  };

  recentStderr = "";
  const child = spawn(command, args, {
    env,
    stdio: ["ignore", "inherit", "pipe"],
    windowsHide: true,
  });

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    const text = String(chunk);
    process.stderr.write(`[acode-backend] ${text}`);
    if (recentStderr.length < 4096) {
      recentStderr += text.slice(0, 4096 - recentStderr.length);
    }
  });

  child.on("exit", () => {
    if (backendChild === child) {
      backendChild = null;
    }
  });

  backendChild = child;
  return child;
}

function checkHealthOnce(port) {
  return new Promise((resolveOk) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/api/health",
        timeout: 500,
      },
      (res) => {
        res.resume();
        resolveOk(res.statusCode === 200);
      },
    );
    req.on("error", () => resolveOk(false));
    req.on("timeout", () => {
      req.destroy();
      resolveOk(false);
    });
  });
}

async function waitForHealth(child, port, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      await new Promise((r) => setTimeout(r, 80));
      const status =
        child.exitCode !== null ? `code ${child.exitCode}` : `signal ${child.signalCode}`;
      const details = recentStderr.trim();
      throw new Error(
        details
          ? `acode backend exited unexpectedly (${status}):\n${details}`
          : `acode backend exited unexpectedly (${status}).`,
      );
    }

    if (await checkHealthOnce(port)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  const details = recentStderr.trim();
  throw new Error(
    details
      ? `Timed out waiting for local acode backend at http://127.0.0.1:${port}/api/health:\n${details}`
      : `Timed out waiting for local acode backend at http://127.0.0.1:${port}/api/health.`,
  );
}

function stopBackend() {
  const child = backendChild;
  backendChild = null;
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
  const killTimer = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    } catch {
      // ignore
    }
  }, 2000);
  killTimer.unref?.();
}

function showStartupError(message) {
  console.error(`[acode-desktop] ${message}`);
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const encoded = JSON.stringify(message);
  void mainWindow.webContents
    .executeJavaScript(`window.__acodeShowError && window.__acodeShowError(${encoded});`)
    .catch(() => {});
}

function setupAppMenu() {
  if (process.platform === "darwin") {
    const template = [
      { role: "appMenu" },
      { role: "editMenu" },
      { role: "viewMenu" },
      { role: "windowMenu" },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  } else {
    Menu.setApplicationMenu(null);
  }
}

function createMainWindow(initialUrl = null) {
  const iconPath = join(__dirname, "icons", "icon.png");
  const win = new BrowserWindow({
    title: "acode — A Lightweight Coding Agent",
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    center: true,
    autoHideMenuBar: true,
    icon: existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  win.on("closed", () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  if (initialUrl) {
    void win.loadURL(initialUrl);
  } else {
    void win.loadFile(join(__dirname, "loading", "index.html"));
  }

  mainWindow = win;
  return win;
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.on("before-quit", () => {
    isQuitting = true;
    stopBackend();
  });

  app.on("will-quit", () => {
    stopBackend();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  app.on("activate", () => {
    if (!mainWindow && !isQuitting) {
      createMainWindow(backendUrl || null);
    }
  });

  void app.whenReady().then(async () => {
    setupAppMenu();
    createMainWindow();

    const externalUrl = process.env.ACODE_GUI_URL?.trim();
    if (externalUrl) {
      backendUrl = externalUrl;
      if (mainWindow && !mainWindow.isDestroyed()) {
        await mainWindow.loadURL(externalUrl);
      }
      return;
    }

    try {
      const port = await findFreePort();
      const targetUrl = `http://127.0.0.1:${port}/`;
      const child = spawnBackend(port);
      await waitForHealth(child, port, 20_000);
      backendUrl = targetUrl;
      if (mainWindow && !mainWindow.isDestroyed()) {
        await mainWindow.loadURL(targetUrl);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showStartupError(msg);
    }
  });
}
