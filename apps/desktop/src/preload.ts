import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { DesktopBridge } from '../../client/src/desktop-bridge.js';

const bridge: DesktopBridge = {
  getDiagnostics: () => ipcRenderer.invoke('desktop:diagnostics'),
  copyFirewallFixCommand: () => ipcRenderer.invoke('desktop:copy-firewall'),
  cleanTempFiles: () => ipcRenderer.invoke('desktop:clean-temp'),
  getSettings: () => ipcRenderer.invoke('desktop:settings'),
  pickDownloadsFolder: () => ipcRenderer.invoke('desktop:pick-folder'),
  showInFolder: (path) => ipcRenderer.invoke('desktop:reveal', path),
  setTransferActive: (active) => ipcRenderer.invoke('desktop:active', active),
  notifyIncoming: (body) => ipcRenderer.invoke('desktop:notify', body),
  registerSource: (file, metadata) => {
    const diskPath = webUtils.getPathForFile(file);
    if (!diskPath) return Promise.reject(new Error('Select a file from disk'));
    return ipcRenderer.invoke('desktop:register', { ...metadata, diskPath });
  },
  download: (input) => ipcRenderer.invoke('desktop:download', input),
  cancel: (operationId) => ipcRenderer.invoke('desktop:cancel', operationId),
  onProgress: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: { operationId: string; bytes: number }) => callback(value);
    ipcRenderer.on('desktop:progress', listener);
    return () => { ipcRenderer.removeListener('desktop:progress', listener); };
  },
};
contextBridge.exposeInMainWorld('lanternDesktop', bridge);
