import { expect, it, vi } from 'vitest';
import type { DesktopBridge } from '../../client/src/desktop-bridge.js';

const electron = vi.hoisted(() => ({ invoke: vi.fn(), expose: vi.fn(), on: vi.fn(), removeListener: vi.fn() }));
vi.mock('electron', () => ({ contextBridge: { exposeInMainWorld: electron.expose }, ipcRenderer: { invoke: electron.invoke, on: electron.on, removeListener: electron.removeListener }, webUtils: { getPathForFile: () => '' } }));
await import('../src/preload.js');
const bridge = electron.expose.mock.calls[0]?.[1] as DesktopBridge;
it('delivers launch files to the replacement subscriber when the first subscription unmounts during IPC', async () => {
  const files = [{ id: 'one', name: 'photo.png', size: '10', mime: 'image/png' }];
  let finish: ((value: typeof files) => void) | undefined;
  electron.invoke.mockReturnValueOnce(new Promise<typeof files>((resolve) => { finish = resolve; })).mockResolvedValueOnce([]);
  const old = vi.fn(); const stopOld = bridge.onLaunchFiles(old); stopOld();
  const current = vi.fn(); const stopCurrent = bridge.onLaunchFiles(current);
  finish?.(files); await vi.waitFor(() => expect(current).toHaveBeenCalledExactlyOnceWith(files));
  expect(old).not.toHaveBeenCalled(); stopCurrent();
  expect(electron.removeListener).toHaveBeenCalledTimes(2);
});
it('keeps clipboard Files out of the zero-copy disk registration path', async () => {
  const before = electron.invoke.mock.calls.length;
  const file = new File(['pixels'], 'clipboard.png', { type: 'image/png' });
  expect(bridge.hasDiskPath(file)).toBe(false);
  await expect(bridge.registerSource(file, { sessionId: 'session', peerId: 'sender', receiverId: 'receiver', fileIndex: 0, path: file.name, size: '6' })).rejects.toThrow('Select a file from disk');
  expect(electron.invoke.mock.calls).toHaveLength(before);
});


it('preserves tray clipboard payloads for the replacement subscriber while the IPC read is pending', async () => {
  electron.invoke.mockReset(); let finish: ((value: { text: string }) => void) | undefined;
  electron.invoke.mockReturnValueOnce(new Promise<{ text: string }>((resolve) => { finish = resolve; })).mockResolvedValueOnce(undefined);
  const old = vi.fn(); const stopOld = bridge.onClipboard(old); stopOld();
  const current = vi.fn(); const stopCurrent = bridge.onClipboard(current);
  finish?.({ text: 'مرحبا clipboard' }); await vi.waitFor(() => expect(current).toHaveBeenCalledExactlyOnceWith({ text: 'مرحبا clipboard' }));
  expect(old).not.toHaveBeenCalled(); stopCurrent();
});
