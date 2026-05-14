const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getCapabilities: () => ipcRenderer.invoke('app:getCapabilities'),
  pickFiles: () => ipcRenderer.invoke('app:pickFiles'),
  pickDirectory: () => ipcRenderer.invoke('app:pickDirectory'),
  startCompression: (jobs) => ipcRenderer.invoke('compress:start', jobs),
  revealFile: (p) => ipcRenderer.invoke('app:revealFile', p),
  openFile: (p) => ipcRenderer.invoke('app:openFile', p),
  // File.path was removed in Electron 32. webUtils.getPathForFile is the replacement.
  getDroppedPath: (file) => webUtils.getPathForFile(file),
  onProgress: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('compress:progress', handler);
    return () => ipcRenderer.off('compress:progress', handler);
  },
});
