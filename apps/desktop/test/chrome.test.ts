import { expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({ menu: vi.fn(), showError: vi.fn(), quit: vi.fn() }));
vi.mock('electron', () => ({
  app: { requestSingleInstanceLock: () => true, on: () => {}, whenReady: () => Promise.resolve(), setAppUserModelId: () => { throw new Error('Stop after chrome initialization'); }, quit: electron.quit },
  Menu: { setApplicationMenu: electron.menu }, dialog: { showErrorBox: electron.showError },
  BrowserWindow: vi.fn(), clipboard: {}, globalShortcut: {}, ipcMain: {}, nativeImage: {}, Notification: {}, powerMonitor: {}, powerSaveBlocker: {}, shell: {}, Tray: vi.fn(),
}));
it('removes the Electron application menu at startup before initializing the desktop window', async () => {
  await import('../src/main');
  await vi.waitFor(() => expect(electron.showError).toHaveBeenCalled());
  expect(electron.menu).toHaveBeenCalledExactlyOnceWith(null);
  expect(electron.quit).toHaveBeenCalledOnce();
});
