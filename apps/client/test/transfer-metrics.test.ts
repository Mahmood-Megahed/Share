import { describe, expect, it, vi } from 'vitest';
import { ProgressTracker } from '@lantern/transfer-core';
import { formatEta, formatSpeed } from '../src/preferences';
describe('smoothed transfer metrics', () => {
  it('averages bursts instead of displaying the latest chunk speed', () => {
    let now = 0; const progress = vi.fn();
    const tracker = new ProgressTracker({ transferId: 'speed', totalBytes: 10_000_000n, totalFiles: 1, now: () => now, onProgress: progress });
    const update = (bytesTransferred: bigint) => tracker.update({ bytesTransferred, currentFileIndex: 0, currentFileName: 'large.bin', state: 'transferring', verifiedFiles: 0 });
    update(0n); now = 1000; update(1_000_000n); now = 2000; update(1_100_000n);
    const expectedSpeed = 1_000_000 + (1 - Math.exp(-1 / 3)) * (500_000 - 1_000_000);
    expect(progress.mock.lastCall?.[0].speedBytesPerSec).toBeCloseTo(expectedSpeed);
    expect(formatSpeed(progress.mock.lastCall?.[0].speedBytesPerSec)).toBe('858.27 KB/s');
    expect(formatEta(progress.mock.lastCall?.[0].etaSeconds)).toBe('10s'); tracker.dispose();
  });
  it('formats speed and remaining time in English and Arabic', () => {
    expect(formatSpeed(2_500_000)).toBe('2.50 MB/s');
    expect(formatSpeed(2000, 'ar')).toBe('2.00 ك.ب/ث');
    expect(formatSpeed(Number.NaN)).toBe('—');
    expect(formatEta(null)).toBe('—'); expect(formatEta(-1)).toBe('—');
    expect(formatEta(61)).toBe('2m'); expect(formatEta(3601, 'ar')).toBe('2 س');
  });
});
