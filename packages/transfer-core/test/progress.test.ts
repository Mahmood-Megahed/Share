import { describe, expect, it, vi } from 'vitest';
import { ProgressTracker } from '../src/progress.js';
import type { ProgressSnapshot, TransferState } from '../src/types.js';

const data = (bytesTransferred: bigint, state: TransferState = 'transferring') => ({
  bytesTransferred, currentFileIndex: 0, currentFileName: 'sample.bin', state, verifiedFiles: 0,
});

describe('ProgressTracker', () => {
  it('throttles to the configured interval and computes rolling speed and ETA', () => {
    let now = 1_000;
    const onProgress = vi.fn<(snapshot: ProgressSnapshot) => void>();
    const tracker = new ProgressTracker({ transferId: 'transfer', totalBytes: 1_000n, totalFiles: 1, intervalMs: 100, now: () => now, onProgress });
    tracker.update(data(100n), true);
    now += 50;
    tracker.update(data(200n));
    expect(onProgress).toHaveBeenCalledTimes(1);
    now += 100;
    tracker.update(data(300n));
    expect(onProgress).toHaveBeenCalledTimes(2);
    expect(onProgress.mock.lastCall?.[0]?.speedBytesPerSec).toBeCloseTo(1_333.333, 2);
    expect(onProgress.mock.lastCall?.[0]?.etaSeconds).toBeCloseTo(0.525, 3);
    tracker.dispose();
  });

  it('clamps bytes and percentages, handles zero totals, and force-flushes terminal state', () => {
    let now = 10;
    const onProgress = vi.fn<(snapshot: ProgressSnapshot) => void>();
    const tracker = new ProgressTracker({ transferId: 'zero', totalBytes: 0n, totalFiles: 0, now: () => now, onProgress });
    tracker.update({ ...data(100n, 'complete'), currentFileIndex: -1, verifiedFiles: 3 }, true);
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(onProgress.mock.lastCall?.[0]).toMatchObject({ bytesTransferred: 0n, completedPercent: 100, remainingPercent: 0, etaSeconds: null, verifiedFiles: 0 });
    now += 5_000;
    tracker.update({ ...data(0n, 'complete'), currentFileIndex: 0 }, true);
    expect(onProgress.mock.lastCall?.[0].completedPercent).toBeLessThanOrEqual(100);
    tracker.dispose();
  });

  it('freezes the transfer average when all acknowledged bytes arrive', () => {
    let now = 0;
    const onProgress = vi.fn<(snapshot: ProgressSnapshot) => void>();
    const tracker = new ProgressTracker({ transferId: 'frozen', totalBytes: 100n, totalFiles: 1, intervalMs: 100, now: () => now, onProgress });
    tracker.update(data(0n), true);
    now = 100;
    tracker.update(data(50n));
    now = 200;
    tracker.update(data(100n));
    const arrivalSpeed = onProgress.mock.lastCall?.[0]?.speedBytesPerSec;
    now = 1_200;
    tracker.update(data(100n, 'verifying'), true);
    expect(arrivalSpeed).toBe(500);
    expect(onProgress.mock.lastCall?.[0]?.speedBytesPerSec).toBe(arrivalSpeed);
    tracker.dispose();
  });

  it('does not emit after dispose', () => {
    const onProgress = vi.fn();
    const tracker = new ProgressTracker({ transferId: 'id', totalBytes: 10n, totalFiles: 1, onProgress });
    tracker.dispose();
    tracker.update(data(1n), true);
    expect(onProgress).not.toHaveBeenCalled();
  });
});
