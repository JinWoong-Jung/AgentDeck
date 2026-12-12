// Runs in every window. Server pages only learn that they are inside the desktop app;
// the server-management API is exposed to the local launcher page alone.
const { contextBridge, ipcRenderer } = require('electron');

const isLauncher = location.protocol === 'file:';

contextBridge.exposeInMainWorld('agentdeck', {
  desktop: true,
  platform: process.platform,
  // the app's own version and updates (from GitHub releases)
  appVersion: () => ipcRenderer.invoke('app:version'),
  appUpdate: () => ipcRenderer.invoke('app:update'),
  releasePage: () => ipcRenderer.invoke('app:releasePage'),
  setTheme: (t) => ipcRenderer.invoke('app:setTheme', t),
  getTheme: () => ipcRenderer.invoke('app:getTheme'),
  ...(isLauncher ? {
    list: () => ipcRenderer.invoke('servers:list'),
    save: (s) => ipcRenderer.invoke('servers:save', s),
    remove: (id) => ipcRenderer.invoke('servers:remove', id),
    connect: (id) => ipcRenderer.invoke('servers:connect', id),
    startRemote: (id) => ipcRenderer.invoke('servers:startRemote', id),
    install: (id) => ipcRenderer.invoke('servers:install', id),
    onStatus: (cb) => ipcRenderer.on('servers:status', (_e, s) => cb(s)),
    // SSH asks for a password or a one-time code
    onAsk: (cb) => ipcRenderer.on('servers:ask', (_e, q) => cb(q)),
    answer: (reqId, answer, save) => ipcRenderer.invoke('servers:answer', reqId, answer, save),
    forget: (id) => ipcRenderer.invoke('servers:forget', id),
  } : {
    // a server page whose login expired asks the app to sign in again
    reconnect: () => ipcRenderer.invoke('server:reconnect'),
    // an MCP sign-in on an SSH server: the browser's return to localhost:port is sent on to the server
    oauthForward: (port) => ipcRenderer.invoke('server:oauthForward', port),
    oauthUnforward: (port) => ipcRenderer.invoke('server:oauthUnforward', port),
  }),
});
