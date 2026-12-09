import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { DesktopBridge, DesktopLaunchFile, DesktopClipboardPayload } from '../../client/src/desktop-bridge.js';

const launchCallbacks = new Set<(files: DesktopLaunchFile[]) => void>();
const pendingLaunchFiles: DesktopLaunchFile[] = [];
type ClipboardPayload = DesktopClipboardPayload;
const clipboardCallbacks = new Set<(value: ClipboardPayload) => void>();
let pendingClipboard: ClipboardPayload | undefined;
function deliverClipboard(): void {
  const callback = clipboardCallbacks.values().next().value;
  if (callback && pendingClipboard) { const value = pendingClipboard; pendingClipboard = undefined; callback(value); }
}
function deliverLaunchFiles(): void {
  const callback = launchCallbacks.values().next().value;
  if (callback && pendingLaunchFiles.length) callback(pendingLaunchFiles.splice(0));
}
const bridge: DesktopBridge = {
  setLanguage: (language) => ipcRenderer.invoke('desktop:language', language),
  runQuickSelfCheck: () => ipcRenderer.invoke('desktop:self-check'),
  setTaskbarProgress: (progress) => ipcRenderer.invoke('desktop:taskbar-progress', progress),
  getDiagnostics: () => ipcRenderer.invoke('desktop:diagnostics'),
  copyFirewallFixCommand: () => ipcRenderer.invoke('desktop:copy-firewall'),
  cleanTempFiles: () => ipcRenderer.invoke('desktop:clean-temp'),
  getSettings: () => ipcRenderer.invoke('desktop:settings'),
  setReceiveOrganization: (value) => ipcRenderer.invoke('desktop:receive-organization', value),
  reportOnlinePeers: (peers) => ipcRenderer.invoke('desktop:online-peers', peers),
  setTransferSpeedLimit: (value) => ipcRenderer.invoke('desktop:transfer-speed-limit', value),
  setGroupLooseFiles: (enabled) => ipcRenderer.invoke('desktop:group-loose-files', enabled),
  readClipboard: () => ipcRenderer.invoke('desktop:read-clipboard'),
  openFolder: (path) => ipcRenderer.invoke('desktop:open-folder', path),
  setDuplicatePolicy: (policy) => ipcRenderer.invoke('desktop:duplicate-policy', policy),
  openSavedFile: (path) => ipcRenderer.invoke('desktop:open-saved-file', path),
  onNetworkRefresh: (callback) => {
    const listener = () => callback(); ipcRenderer.on('desktop:network-refreshed', listener);
    return () => { ipcRenderer.removeListener('desktop:network-refreshed', listener); };
  },
  onClipboard: (callback) => {
    clipboardCallbacks.add(callback);
    const listener = () => { void ipcRenderer.invoke('desktop:take-clipboard').then((value: ClipboardPayload | undefined) => { if (value) pendingClipboard = value; deliverClipboard(); }).catch(() => undefined); };
    ipcRenderer.on('desktop:clipboard-available', listener); deliverClipboard(); listener();
    return () => { clipboardCallbacks.delete(callback); ipcRenderer.removeListener('desktop:clipboard-available', listener); };
  },
  setHotkeyEnabled: (enabled) => ipcRenderer.invoke('desktop:hotkey', enabled),
  setSendToEnabled: (enabled) => ipcRenderer.invoke('desktop:send-to', enabled),
  openLink: (url) => ipcRenderer.invoke('desktop:open-link', url),
  copyText: (text) => ipcRenderer.invoke('desktop:copy-text', text),
  getFreeSpaceBytes: () => ipcRenderer.invoke('desktop:free-space'),
  hasDiskPath: (file) => Boolean(webUtils.getPathForFile(file)),
  registerDiskSource: (id, metadata) => ipcRenderer.invoke('desktop:register', { ...metadata, sourceId: id }),
  readSource: (id, offset, length) => ipcRenderer.invoke('desktop:read-source', { id, offset, length }),
  releaseSource: (id) => ipcRenderer.invoke('desktop:release-source', id),
  onLaunchFiles: (callback) => {
    launchCallbacks.add(callback);
    const listener = () => {
      void ipcRenderer.invoke('desktop:take-launch-files').then((files: DesktopLaunchFile[]) => { pendingLaunchFiles.push(...files); deliverLaunchFiles(); }).catch(() => undefined);
    };
    ipcRenderer.on('desktop:launch-files-available', listener);
    deliverLaunchFiles(); listener();
    return () => { launchCallbacks.delete(callback); ipcRenderer.removeListener('desktop:launch-files-available', listener); };
  },
  pickDownloadsFolder: () => ipcRenderer.invoke('desktop:pick-folder'),
  showInFolder: (path) => ipcRenderer.invoke('desktop:reveal', path),
  setTransferActive: (active) => ipcRenderer.invoke('desktop:active', active),
  notifyIncoming: (body) => ipcRenderer.invoke('desktop:notify', body),
  registerSource: (file, metadata) => {
    const diskPath = webUtils.getPathForFile(file);
    if (!diskPath) return Promise.reject(new Error('Select a file from disk'));
    return ipcRenderer.invoke('desktop:register', { ...metadata, diskPath });
  },
  uploadSource: (source, input) => ipcRenderer.invoke('desktop:upload', { ...input, ...(typeof source === 'string' ? { sourceId: source } : { diskPath: webUtils.getPathForFile(source) }) }),
  download: (input) => ipcRenderer.invoke('desktop:download', input),
  setHttpPaused: (operationId, paused) => ipcRenderer.invoke('desktop:http-paused', { operationId, paused }),
  setTransferPaused: (paused) => ipcRenderer.invoke('desktop:paused', paused),
  cancel: (operationId) => ipcRenderer.invoke('desktop:cancel', operationId),
  onProgress: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: { operationId: string; bytes: number }) => callback(value);
    ipcRenderer.on('desktop:progress', listener);
    return () => { ipcRenderer.removeListener('desktop:progress', listener); };
  },
};
contextBridge.exposeInMainWorld('lanternDesktop', bridge);
