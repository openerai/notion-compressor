const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getCapabilities: () => ipcRenderer.invoke('app:getCapabilities'),
  pickFiles: () => ipcRenderer.invoke('app:pickFiles'),
  pickDirectory: () => ipcRenderer.invoke('app:pickDirectory'),
  startCompression: (jobs) => ipcRenderer.invoke('compress:start', jobs),
  revealFile: (p) => ipcRenderer.invoke('app:revealFile', p),
  openFile: (p) => ipcRenderer.invoke('app:openFile', p),
  // File.path was removed in Electron 32. webUtils.getPathForFile is the replacement.
  // On some Windows setups (UAC mismatch, sandbox drop sources) this can still return ''.
  getDroppedPath: (file) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch (e) {
      return '';
    }
  },
  // Fallback when no native path is available: write the dropped bytes to a temp file
  // and process from there. Slower than a direct path but always works.
  saveTempFile: (name, data) => ipcRenderer.invoke('app:saveTempFile', { name, data }),
  getUpdateState: () => ipcRenderer.invoke('update:getState'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateState: (cb) => {
    const handler = (_e, state) => cb(state);
    ipcRenderer.on('update:state', handler);
    return () => ipcRenderer.off('update:state', handler);
  },
  onProgress: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('compress:progress', handler);
    return () => ipcRenderer.off('compress:progress', handler);
  },
});
