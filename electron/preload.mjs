import { contextBridge, ipcRenderer } from "electron";

const apiArgument = process.argv.find((argument) => argument.startsWith("--agens-api="));
const platformArgument = process.argv.find((argument) => argument.startsWith("--agens-platform="));
const apiBase = apiArgument ? apiArgument.slice("--agens-api=".length) : "http://127.0.0.1:7788";
const platform = platformArgument ? platformArgument.slice("--agens-platform=".length) : process.platform;

contextBridge.exposeInMainWorld("agens", {
  apiBase,
  platform,
  openViewer: (sessionId) => ipcRenderer.invoke("agens:open-viewer", sessionId),
  openTerminal: (sessionId) => ipcRenderer.invoke("agens:open-terminal", sessionId),
  openExternal: (url) => ipcRenderer.invoke("agens:open-external", url),
  window: (action) => ipcRenderer.invoke("agens:window", action),
  relaunch: () => ipcRenderer.invoke("agens:relaunch"),
  version: () => ipcRenderer.invoke("agens:version"),
});
