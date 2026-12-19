const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dnsApi', {
  isElectron: true,
  getPlatformInfo: () => ipcRenderer.invoke('dns:platform-info'),
  getAdapters: () => ipcRenderer.invoke('dns:get-adapters'),
  applyDns: (payload) => ipcRenderer.invoke('dns:apply', payload),
  resetDns: (payload) => ipcRenderer.invoke('dns:reset', payload),
  flushCache: () => ipcRenderer.invoke('dns:flush-cache'),
  // ping payloads: { ip, domain?, timeoutMs?, samples? } / { ips, domain?, timeoutMs?, samples? }
  pingServer: (payload) => ipcRenderer.invoke('dns:ping', payload),
  pingBatch: (payload) => ipcRenderer.invoke('dns:ping-batch', payload),
  resolveDomain: (payload) => ipcRenderer.invoke('dns:resolve', payload),
  getState: () => ipcRenderer.invoke('store:get-state'),
  saveState: (state) => ipcRenderer.invoke('store:save-state', state),
  updateSettings: (settings) => ipcRenderer.invoke('store:update-settings', settings),
  appendLog: (entry) => ipcRenderer.invoke('store:append-log', entry),
  checkGitUpdates: (opts) => ipcRenderer.invoke('git:check-updates', opts),
  applyGitUpdate: (opts) => ipcRenderer.invoke('git:apply-update', opts),
  onUpdateProgress: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('git:update-progress', handler);
    return () => ipcRenderer.removeListener('git:update-progress', handler);
  },
  // Fired when main changes DNS state on its own (auto-connect, failover,
  // tray reset). Callback receives the full persisted state.
  onStateChanged: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('dns:state-changed', handler);
    return () => ipcRenderer.removeListener('dns:state-changed', handler);
  },
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  relaunchApp: () => ipcRenderer.invoke('app:relaunch'),
});
