import { describe, expect, it, vi } from 'vitest';
import { ProgressTracker } from '../src/progress.js';
import type { ProgressSnapshot } from '../src/types.js';

describe('completed selected transfer progress', () => {
  it('captures arrival before display throttling and keeps its average through verification', () => {
    let now = 0;
    const onProgress = vi.fn<(snapshot: ProgressSnapshot) => void>();
    const tracker = new ProgressTracker({ transferId: 'throttled', totalBytes: 100n, totalFiles: 1, now: () => now, onProgress });
    const progress = { currentFileIndex: 0, currentFileName: 'photo.jpg', verifiedFiles: 0 };
    tracker.update({ ...progress, bytesTransferred: 0n, state: 'transferring' }, true);
    now = 20;
    tracker.update({ ...progress, bytesTransferred: 100n, state: 'transferring' });
    expect(onProgress.mock.lastCall?.[0]).toMatchObject({ completedPercent: 100, speedBytesPerSec: 5_000 });
    now = 60_000;
    tracker.update({ ...progress, bytesTransferred: 100n, state: 'verifying' }, true);
    expect(onProgress.mock.lastCall?.[0].speedBytesPerSec).toBe(5_000);
    now = 120_000;
    tracker.update({ ...progress, bytesTransferred: 100n, state: 'complete', verifiedFiles: 1 }, true);
    expect(onProgress.mock.lastCall?.[0].speedBytesPerSec).toBe(5_000);
    tracker.dispose();
  });

  it('preserves sparse manifest indices and protects selection metadata from mutation', () => {
    const acceptedFileIndices = [0, 2];
    const onProgress = vi.fn<(snapshot: ProgressSnapshot) => void>();
    const tracker = new ProgressTracker({ transferId: 'selected', totalBytes: 20n, totalFiles: 2, acceptedFileIndices, onProgress });
    acceptedFileIndices[1] = 1;
    tracker.update({ bytesTransferred: 10n, currentFileIndex: 2, currentFileName: 'third.bin', state: 'transferring', verifiedFiles: 1 }, true);
    expect(onProgress.mock.lastCall?.[0]).toMatchObject({ currentFileIndex: 2, totalFiles: 2, acceptedFileIndices: [0, 2] });
    onProgress.mock.lastCall?.[0].acceptedFileIndices?.push(3);
    tracker.update({ bytesTransferred: 10n, currentFileIndex: 1, currentFileName: 'skipped.bin', state: 'transferring', verifiedFiles: 1 }, true);
    expect(onProgress.mock.lastCall?.[0]).toMatchObject({ currentFileIndex: -1, acceptedFileIndices: [0, 2] });
    tracker.dispose();
  });

  it('excludes the consent wait from the completed transfer average', () => {
    let now = 0;
    const onProgress = vi.fn<(snapshot: ProgressSnapshot) => void>();
    const tracker = new ProgressTracker({ transferId: 'consent', totalBytes: 100n, totalFiles: 1, now: () => now, onProgress });
    const progress = { currentFileIndex: 0, currentFileName: 'photo.jpg', verifiedFiles: 0 };
    tracker.update({ ...progress, bytesTransferred: 0n, state: 'awaiting-consent' }, true);
    now = 60_000;
    tracker.update({ ...progress, bytesTransferred: 0n, state: 'transferring' }, true);
    now += 1_000;
    tracker.update({ ...progress, bytesTransferred: 100n, state: 'verifying' }, true);
    expect(onProgress.mock.lastCall?.[0].speedBytesPerSec).toBe(100);
    tracker.dispose();
  });

  it('excludes already resumed bytes from the completed transfer average', () => {
    let now = 0;
    const onProgress = vi.fn<(snapshot: ProgressSnapshot) => void>();
    const tracker = new ProgressTracker({ transferId: 'resumed', totalBytes: 1_000n, totalFiles: 1, now: () => now, onProgress });
    const progress = { currentFileIndex: 0, currentFileName: 'resumed.bin', verifiedFiles: 0 };
    tracker.update({ ...progress, bytesTransferred: 900n, state: 'transferring' }, true);
    now = 1_000;
    tracker.update({ ...progress, bytesTransferred: 1_000n, state: 'verifying' }, true);
    expect(onProgress.mock.lastCall?.[0].speedBytesPerSec).toBe(100);
    tracker.dispose();
  });
});
