import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createDownloadPart, DownloadLayout, hashDiskFile, publishDownload } from '../../signaling/src/disk-storage.js';
import { openSavedFile } from '../src/open-saved-file.js';
import { readClipboard } from '../src/clipboard.js';
import { watchWake } from '../src/wake.js';

const roots: string[] = [];
async function directory() { const root = await realpath(await mkdtemp(join(tmpdir(), 'lanshare-hardening-'))); roots.push(root); return root; }
afterEach(async () => { vi.useRealTimers(); await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
it.each(['image.png', 'photo.JPG', 'report.pdf', 'video.mp4', 'music.flac', 'notes.txt'])('opens safe %s only inside canonical downloads', async (name) => {
  const root = await directory(), path = join(root, name); await writeFile(path, 'passive test');
  const shell = { openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() };
  await openSavedFile(root, path, shell); expect(shell.openPath).toHaveBeenCalledExactlyOnceWith(path); expect(shell.showItemInFolder).not.toHaveBeenCalled();
});
it.each(['run.exe', 'run.EXE', 'run.bat', 'run.cmd', 'run.ps1', 'run.vbs', 'run.msi', 'run.lnk', 'run.url', 'run.js', 'run.hta', 'run.scr', 'run.com', 'run.svg', 'run.html', 'run.txt.exe'])('reveals %s without executing it', async (name) => {
  const root = await directory(), path = join(root, name); await writeFile(path, 'untrusted');
  const shell = { openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() };
  await openSavedFile(root, path, shell); expect(shell.openPath).not.toHaveBeenCalled(); expect(shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith(path);
});
it('rejects traversal, sibling-prefix paths, directory targets and junction escapes before shell access', async () => {
  const root = await directory(), outside = await directory(), escaped = join(outside, 'private.pdf'); await writeFile(escaped, 'private');
  const shell = { openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() };
  await symlink(outside, join(root, 'linked'), 'junction');
  for (const path of [escaped, root, `${root}/../${root.split(/[\\/]/u).at(-1)}/report.pdf`, join(root, 'linked', 'private.pdf'), 'relative.pdf', `${escaped}\0`]) await expect(openSavedFile(root, path, shell)).rejects.toThrow();
  expect(shell.openPath).not.toHaveBeenCalled(); expect(shell.showItemInFolder).not.toHaveBeenCalled();
});
it('reports missing files and viewer failures without a rejected shell operation escaping', async () => {
  const root = await directory(); const path = join(root, 'report.pdf');
  const shell = { openPath: vi.fn(async () => 'No viewer installed'), showItemInFolder: vi.fn() };
  await expect(openSavedFile(root, path, shell)).rejects.toThrow(); await writeFile(path, 'pdf');
  await expect(openSavedFile(root, path, shell)).rejects.toThrow('No viewer installed');
});
it('keeps Auto-Rename default and skips only exact size plus SHA-256 matches in original Unicode folders', async () => {
  const root = await directory(); const path = 'مجلد 📁/داخل/report.txt'; const bytes = Buffer.from('hello');
  const digest = { size: String(bytes.length), sha256: createHash('sha256').update(bytes).digest('hex') };
  const publish = async (policy: 'auto-rename' | 'skip-identical', payload = bytes, target = path) => {
    const layout = new DownloadLayout(root, policy); const relative = await layout.path(target);
    const part = await createDownloadPart(root, target); await writeFile(part, payload);
    return publishDownload(part, root, relative, policy, { size: String(payload.length), sha256: createHash('sha256').update(payload).digest('hex') });
  };
  const original = await publish('auto-rename'); expect(await hashDiskFile(original)).toBe(digest.sha256);
  const existing = await publish('skip-identical'); expect(existing).toBe(original);
  expect(await readdir(root)).toEqual(['مجلد 📁']); expect(await readdir(join(root, 'مجلد 📁', 'داخل'))).toEqual(['report.txt']);
  const changed = await publish('skip-identical', Buffer.from('HELLO')); expect(changed).toBe(join(root, 'مجلد 📁', 'داخل', 'report (1).txt'));
  expect(await hashDiskFile(original)).toBe(digest.sha256);
  await publish('skip-identical', Buffer.alloc(0), 'مجلد 📁/داخل/empty.txt');
  const empty = await publish('skip-identical', Buffer.alloc(0), 'مجلد 📁/داخل/empty.txt'); expect(empty).toBe(join(root, 'مجلد 📁', 'داخل', 'empty.txt'));
  await publish('auto-rename'); expect(await readdir(root)).toEqual(['مجلد 📁', 'مجلد 📁 (1)']);
  expect((await readdir(root)).some((name) => name.endsWith('.part'))).toBe(false);
});
it('rejects duplicate lookup through a junction to an outside same-size same-hash file', async () => {
  const root = await directory(), outside = await directory(); await mkdir(join(outside, 'inner')); await writeFile(join(outside, 'inner', 'file.txt'), 'hello');
  await symlink(outside, join(root, 'escape'), 'junction');
  await expect(new DownloadLayout(root, 'skip-identical').path('escape/inner/file.txt')).rejects.toThrow('Unsafe');
});
it('debounces resume plus unlock, refreshes before renderer notification and removes all listeners on disposal', async () => {
  vi.useFakeTimers(); const monitor = new EventEmitter(), order: string[] = [];
  const refresh = vi.fn(async () => { order.push('interfaces + discovery'); }); const notify = vi.fn(() => { order.push('renderer'); });
  const stop = watchWake(monitor, refresh, notify);
  monitor.emit('resume'); monitor.emit('unlock-screen'); await vi.advanceTimersByTimeAsync(500);
  expect(refresh).toHaveBeenCalledOnce(); expect(order).toEqual(['interfaces + discovery', 'renderer']);
  monitor.emit('resume'); stop(); await vi.runAllTimersAsync(); expect(refresh).toHaveBeenCalledOnce();
  expect(monitor.listenerCount('resume')).toBe(0); expect(monitor.listenerCount('unlock-screen')).toBe(0);
});
it('contains refresh failures and allows the next wake to recover', async () => {
  vi.useFakeTimers(); const monitor = new EventEmitter(), notify = vi.fn(), failed = vi.fn();
  const refresh = vi.fn().mockRejectedValueOnce(new Error('network unavailable')).mockResolvedValueOnce([]);
  const stop = watchWake(monitor, refresh, notify, failed);
  monitor.emit('resume'); await vi.advanceTimersByTimeAsync(500); expect(failed).toHaveBeenCalledOnce(); expect(notify).not.toHaveBeenCalled();
  monitor.emit('unlock-screen'); await vi.advanceTimersByTimeAsync(500); expect(notify).toHaveBeenCalledOnce(); stop();
});
it('preloads a PNG from the async Electron clipboard and falls back to exact Unicode text', async () => {
  const bytes = Buffer.from('png fixture');
  const clipboard = { read: vi.fn(async () => [{ types: ['image/png'], getType: async () => new Blob([bytes]) }]), readText: vi.fn(async () => 'مرحبا\nClipboard 😀') };
  expect(await readClipboard(clipboard)).toEqual({ png: bytes.toString('base64') }); expect(clipboard.readText).not.toHaveBeenCalled();
  clipboard.read.mockResolvedValue([]); expect(await readClipboard(clipboard)).toEqual({ text: 'مرحبا\nClipboard 😀' });
});
