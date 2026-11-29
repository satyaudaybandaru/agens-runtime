import { app, BrowserWindow, ipcMain, Menu, screen, shell } from "electron";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PRELOAD = path.join(__dirname, "preload.mjs");
const ICON = path.join(__dirname, "icon.png");

/** The installer records the engine port, registry, and container CLI here. */
function readUiState() {
  try {
    const configBase = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
    const bootstrap = JSON.parse(readFileSync(path.join(configBase, "agens", "location.json"), "utf8"));
    if (!bootstrap?.home) return null;
    return JSON.parse(readFileSync(path.join(bootstrap.home, "runtime", "ui-manager.json"), "utf8"));
  } catch {
    return null;
  }
}

const UI_STATE = readUiState();
if (UI_STATE?.env && typeof UI_STATE.env === "object") {
  for (const [key, value] of Object.entries(UI_STATE.env)) {
    if (key.startsWith("AGENS_") && typeof value === "string" && !process.env[key]) process.env[key] = value;
  }
}
const DEFAULT_PORT = Number(process.env.AGENS_PORT || UI_STATE?.port || 7788);
const IS_DEV = Boolean(process.env.AGENS_UI_DEV_URL);

let apiBase = `http://127.0.0.1:${DEFAULT_PORT}`;
let manager = null;
let api = null;
let mainWindow = null;
const viewers = new Set();

async function health(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(900),
    });
    if (!response.ok) return false;
    const body = await response.json().catch(() => null);
    return body?.ok === true && typeof body?.version === "string";
  } catch {
    return false;
  }
}

async function ensureApi() {
  if (await health(DEFAULT_PORT)) {
    apiBase = `http://127.0.0.1:${DEFAULT_PORT}`;
    return;
  }

  const { SessionManager } = await import("../dist/runtime/session.js");
  const { createApiServer } = await import("../dist/server/http.js");
  manager = await SessionManager.create();
  manager.startReaper();

  for (const port of [DEFAULT_PORT, DEFAULT_PORT + 1, DEFAULT_PORT + 2]) {
    const candidate = createApiServer({
      manager,
      catalog: manager.catalog,
      host: "127.0.0.1",
      port,
      version: "0.1.0-alpha.1",
      openViewer: (sessionId) => {
        createWindow({ viewer: true, sessionId });
        return true;
      },
    });
    try {
      await candidate.listen();
      api = candidate;
      apiBase = `http://127.0.0.1:${port}`;
      return;
    } catch (error) {
      await candidate.close().catch(() => undefined);
      if (port === DEFAULT_PORT + 2) throw error;
    }
  }
}

function menu() {
  const template = [
    ...(process.platform === "darwin"
      ? [{ label: app.name, submenu: [{ role: "about" }, { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, { role: "quit" }] }]
      : []),
    { label: "File", submenu: [{ role: "close" }, ...(process.platform === "darwin" ? [] : [{ role: "quit" }])] },
    { label: "View", submenu: [{ role: "reload" }, { role: "toggleDevTools" }, { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" }] },
    { label: "Window", submenu: [{ role: "minimize" }, { role: "zoom" }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function load(window, route = "") {
  if (IS_DEV) {
    const url = process.env.AGENS_UI_DEV_URL.replace(/\/+$/, "");
    return window.loadURL(`${url}/#${route.startsWith("/") ? route : `/${route}`}`);
  }
  return window.loadFile(path.join(ROOT, "dist-ui", "index.html"), {
    hash: route.startsWith("/") ? route : `/${route}`,
  });
}

function createWindow({ route = "", viewer = false, terminal = false, sessionId = "" } = {}) {
  // Keep the default window inside the usable desktop, including HiDPI setups
  // where 900 logical pixels can be taller than the work area.
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  // Default main-window shape: the user's chosen width at the minimum height
  // the window allows. Electron's X11 resize margins make this a 1614x893 outer
  // window at this display's 1.203125 scale factor.
  const preferredWidth = terminal ? 1040 : viewer ? 1180 : 1307;
  const preferredHeight = terminal ? 720 : viewer ? 820 : 700;
  const width = Math.min(preferredWidth, Math.max(720, workArea.width - 48));
  const height = Math.min(preferredHeight, Math.max(480, workArea.height - 48));
  const window = new BrowserWindow({
    width,
    height,
    minWidth: Math.min(terminal ? 720 : viewer ? 720 : 1100, width),
    minHeight: Math.min(terminal ? 480 : viewer ? 520 : 700, height),
    backgroundColor: "#080808",
    icon: ICON,
    frame: false,
    titleBarStyle: "hidden",
    show: false,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      additionalArguments: [`--agens-api=${apiBase}`, `--agens-platform=${process.platform}`],
    },
  });

  window.once("ready-to-show", () => window.show());
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });

  if (viewer || terminal) viewers.add(window);
  window.on("closed", () => {
    viewers.delete(window);
    if (window === mainWindow) mainWindow = null;
  });

  void load(window, route || (terminal && sessionId ? `/terminal/${sessionId}` : viewer && sessionId ? `/viewer/${sessionId}` : ""));
  return window;
}

function focused(event) {
  return BrowserWindow.fromWebContents(event.sender);
}

ipcMain.handle("agens:window", (event, action) => {
  const window = focused(event);
  if (!window) return false;
  if (action === "minimize") window.minimize();
  else if (action === "maximize") window.isMaximized() ? window.unmaximize() : window.maximize();
  else if (action === "close") window.close();
  return true;
});

ipcMain.handle("agens:open-viewer", (_event, sessionId) => {
  if (typeof sessionId !== "string" || !sessionId) return false;
  createWindow({ viewer: true, sessionId });
  return true;
});

ipcMain.handle("agens:open-terminal", (_event, sessionId) => {
  if (typeof sessionId !== "string" || !sessionId) return false;
  createWindow({ terminal: true, sessionId });
  return true;
});

ipcMain.handle("agens:open-external", async (_event, url) => {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return false;
  await shell.openExternal(url);
  return true;
});

ipcMain.handle("agens:relaunch", () => {
  // Give the renderer a tick to paint any final state before Electron exits.
  setTimeout(() => {
    app.relaunch();
    app.quit();
  }, 150);
  return true;
});

ipcMain.handle("agens:version", () => app.getVersion());

app.whenReady().then(async () => {
  if (!existsSync(path.join(ROOT, "dist-ui", "index.html")) && !IS_DEV) {
    throw new Error("UI is not built. Run `npm run build:ui` first.");
  }
  await ensureApi();
  menu();
  mainWindow = createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
  });
}).catch((error) => {
  console.error(error);
  app.quit();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  void api?.close().catch(() => undefined);
  void manager?.close().catch(() => undefined);
});
