import { describe, expect, it, vi } from 'vitest';
import { taskbarProgress } from '../../client/src/taskbar-progress.js';
import type { TaskbarTransfer } from '../../client/src/taskbar-progress.js';
import { TransferQuitGuard, validateTaskbarProgress } from '../src/transfer-ui.js';
import { checkDownloads } from '../src/self-check.js';
import { mkdtemp, readdir, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('native transfer UI', () => {
  const transfer = (state: TaskbarTransfer['state'], paused = false, percent = 25) => ({ state, paused, progress: { completedPercent: percent } }) as TaskbarTransfer;
  it('maps active, paused, failure and terminal taskbar states', () => {
    expect(taskbarProgress(transfer('transferring'))).toEqual({ value: 0.25, mode: 'normal' });
    expect(taskbarProgress(transfer('transferring', true))).toEqual({ value: 0.25, mode: 'paused' });
    expect(taskbarProgress(transfer('failed'))).toEqual({ value: 0.25, mode: 'error' });
    for (const state of ['complete', 'cancelled', 'declined'] as const) expect(taskbarProgress(transfer(state))).toEqual({ value: -1, mode: 'none' });
    expect(taskbarProgress(null)).toEqual({ value: -1, mode: 'none' });
    expect(taskbarProgress(transfer('transferring', false, Infinity)).value).toBe(0);
    expect(taskbarProgress(transfer('transferring', false, 120)).value).toBe(1);
  });
  it('rejects malformed renderer progress at the restricted IPC boundary', () => {
    for (const value of [null, {}, { value: NaN, mode: 'normal' }, { value: Infinity, mode: 'error' }, { value: -1, mode: 'normal' }, { value: 2, mode: 'paused' }, { value: 0, mode: 'none' }, { value: 0, mode: 'indeterminate' }]) expect(() => validateTaskbarProgress(value)).toThrow();
    expect(validateTaskbarProgress({ value: 0.5, mode: 'paused', ignored: 'extra' })).toEqual({ value: 0.5, mode: 'paused' });
  });
  it('quits immediately when idle and respects cancel during an active transfer', async () => {
    const guard = new TransferQuitGuard(); const confirm = vi.fn(async () => false); const quit = vi.fn();
    await guard.request(false, confirm, quit); expect(quit).toHaveBeenCalledOnce(); expect(confirm).not.toHaveBeenCalled(); quit.mockClear();
    await guard.request(true, confirm, quit); expect(confirm).toHaveBeenCalledOnce(); expect(quit).not.toHaveBeenCalled();
    confirm.mockResolvedValue(true); await guard.request(true, confirm, quit); expect(quit).toHaveBeenCalledOnce();
  });
  it('does not open concurrent quit dialogs and recovers from dialog rejection', async () => {
    const guard = new TransferQuitGuard(); const quit = vi.fn(); let finish: ((confirmed: boolean) => void) | undefined;
    const confirm = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const first = guard.request(true, confirm, quit); await guard.request(true, confirm, quit);
    expect(confirm).toHaveBeenCalledOnce(); finish?.(false); await first; expect(quit).not.toHaveBeenCalled();
    await expect(guard.request(true, async () => { throw new Error('closed'); }, quit)).rejects.toThrow('closed');
    await guard.request(false, confirm, quit); expect(quit).toHaveBeenCalledOnce();
  });
  it('probes downloads with a real write, cleans up and returns generic results for missing folders', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lanshare-self-check-'));
    try {
      const result = await checkDownloads(directory); expect(result.downloadsWritable).toBe(true); expect(BigInt(result.freeBytes ?? '0')).toBeGreaterThan(0n);
      expect(await readdir(directory)).toEqual([]);
      const failure = await checkDownloads(join(directory, 'personal-secret.txt'));
      expect(failure).toEqual({ downloadsWritable: false }); expect(JSON.stringify(failure)).not.toContain('personal-secret');
    } finally { await rmdir(directory); }
  });
});
