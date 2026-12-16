const { contextBridge } = require("electron");

contextBridge.exposeInMainWorld("acodeDesktop", {
  isElectron: true,
  platform: process.platform,
});
