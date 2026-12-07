import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseFileArguments, LaunchFileQueue, SummonHotkey } from '../src/launch.js';
import { checkAvailableStorage, InsufficientStorageError } from '../../client/src/transfer-presentation.js';

describe('desktop launch files', () => {
  it('filters executable, flags, directories, missing paths, and duplicates before forwarding', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lanshare-cli-'));
    try {
      await writeFile(join(root, 'photo.png'), 'pixels'); await mkdir(join(root, 'folder'));
      const files = await parseFileArguments(['LanShare.exe', '--hidden', 'photo.png', 'missing', 'folder', 'photo.png'], root, true);
      expect(files).toEqual([await realpath(join(root, 'photo.png'))]);
      const queue = new LaunchFileQueue(); queue.add(files);
      const forwarded: string[][] = []; queue.flush((paths) => forwarded.push(paths));
      queue.flush((paths) => forwarded.push(paths));
      expect(forwarded).toEqual([files]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it('does not stage the development entry point', async () => {
    expect(await parseFileArguments(['electron', import.meta.filename, import.meta.filename], process.cwd(), false)).toEqual([import.meta.filename]);
  });
});
describe('summon hotkey', () => {
  it('defaults off, tolerates a conflicting shortcut, toggles, and unregisters on disposal', () => {
    const shortcuts = { register: vi.fn().mockReturnValueOnce(false).mockReturnValue(true), unregister: vi.fn() };
    const focus = vi.fn(); const hotkey = new SummonHotkey(shortcuts, focus);
    expect(hotkey.status).toEqual({ hotkeyEnabled: false, hotkeyRegistered: false });
    expect(shortcuts.register).not.toHaveBeenCalled();
    expect(hotkey.setEnabled(true)).toEqual({ hotkeyEnabled: true, hotkeyRegistered: false });
    expect(hotkey.setEnabled(false)).toEqual({ hotkeyEnabled: false, hotkeyRegistered: false });
    expect(hotkey.setEnabled(true)).toEqual({ hotkeyEnabled: true, hotkeyRegistered: true });
    shortcuts.register.mock.calls[1]?.[1](); expect(focus).toHaveBeenCalledOnce();
    hotkey.dispose(); expect(shortcuts.unregister).toHaveBeenCalledWith('CommandOrControl+Alt+L');
  });
});
describe('storage pre-flight margin', () => {
  const margin = 50n * 1024n * 1024n;
  it('rejects a transfer that fits by itself but not with the 50 MiB reserve', () => {
    expect(() => checkAvailableStorage(1024n, 1024n + margin - 1n)).toThrow(InsufficientStorageError);
  });
  it('accepts the exact boundary using bigint arithmetic', () => {
    expect(() => checkAvailableStorage(1n << 50n, (1n << 50n) + margin)).not.toThrow();
  });
});
