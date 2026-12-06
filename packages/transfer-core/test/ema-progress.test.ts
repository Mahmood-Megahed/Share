import { describe, expect, it, vi } from 'vitest';
import { ProgressTracker } from '../src/progress.js';
import type { ProgressSnapshot } from '../src/types.js';

function setup(totalBytes = 1_000_000_000n) {
  let now = 0;
  const progress = vi.fn<(snapshot: ProgressSnapshot) => void>();
  const tracker = new ProgressTracker({ transferId: 'ema', totalBytes, totalFiles: 1, now: () => now, onProgress: progress });
  const update = (bytes: bigint, state: ProgressSnapshot['state'] = 'transferring') => tracker.update({ bytesTransferred: bytes, currentFileIndex: 0, currentFileName: 'sample.bin', verifiedFiles: 0, state }, true);
  return { tracker, progress, update, time: (at: number) => { now = at; } };
}
describe('EMA speed and ETA', () => {
  it('limits wild chunk jitter in speed and ETA while still adapting to sustained changes', () => {
    const test = setup(); test.update(0n); test.time(1000); test.update(1_000_000n);
    let bytes = 1_000_000n; let previous = test.progress.mock.lastCall?.[0];
    for (let i = 2; i <= 30; i++) {
      test.time(i * 1000); bytes += i % 2 ? 100n : 10_000_000n; test.update(bytes);
      const current = test.progress.mock.lastCall?.[0];
      expect(current?.speedBytesPerSec).toBeGreaterThan(previous!.speedBytesPerSec / 1.2);
      expect(current?.speedBytesPerSec).toBeLessThan(previous!.speedBytesPerSec * 1.3);
      expect(current?.etaSeconds).toBeGreaterThan(previous!.etaSeconds! / 1.3);
      expect(current?.etaSeconds).toBeLessThan(previous!.etaSeconds! * 1.3);
      previous = current;
    }
    expect(previous!.speedBytesPerSec).toBeGreaterThan(1_000_000); test.tracker.dispose();
  });
  it('returns finite zero-byte and paused metrics and excludes pause time from frozen completion throughput', () => {
    const zero = setup(0n); zero.update(0n, 'complete');
    expect(zero.progress.mock.lastCall?.[0]).toMatchObject({ speedBytesPerSec: 0, etaSeconds: null, completedPercent: 100 });
    const test = setup(1000n); test.update(0n); test.time(1000); test.update(500n);
    test.tracker.setPaused(true); test.time(61_000); test.update(500n);
    expect(test.progress.mock.lastCall?.[0]).toMatchObject({ speedBytesPerSec: 0, etaSeconds: null });
    test.tracker.setPaused(false); test.time(62_000); test.update(1000n);
    expect(test.progress.mock.lastCall?.[0]).toMatchObject({ speedBytesPerSec: 500, completedPercent: 100 });
    test.time(120_000); test.update(1000n, 'verifying'); test.time(180_000); test.update(1000n, 'complete');
    expect(test.progress.mock.lastCall?.[0].speedBytesPerSec).toBe(500);
    for (const [snapshot] of test.progress.mock.calls) { expect(Number.isFinite(snapshot.speedBytesPerSec)).toBe(true); expect(snapshot.etaSeconds === null || Number.isFinite(snapshot.etaSeconds)).toBe(true); }
    test.tracker.dispose(); zero.tracker.dispose();
  });
  it('handles unchanged timestamps, backwards clocks and resumed byte counters safely', () => {
    const test = setup(); test.update(100n); test.update(100n); test.time(-1); test.update(50n); test.time(1000); test.update(500n);
    for (const [snapshot] of test.progress.mock.calls) { expect(Number.isFinite(snapshot.speedBytesPerSec)).toBe(true); expect(snapshot.speedBytesPerSec).toBeGreaterThanOrEqual(0); }
    test.tracker.dispose();
  });
});
