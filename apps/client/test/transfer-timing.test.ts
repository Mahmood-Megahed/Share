// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { TransferTiming } from '../src/transfer-timing';
import { diagnosticSummary, diagnosticsPayload } from '../src/diagnostics';
import type { ClientSnapshot } from '../src/runtime';

describe('local transfer stage timing', () => {
  it('measures handshake, overlapping workers and publication without counting native timings twice', async () => {
    let now = 0;
    const timing = new TransferTiming(() => now);
    now = 20; timing.handshakeComplete(2);
    await timing.measure(0, 'networkTransferMs', async () => { now = 120; });
    await timing.measure(0, 'hashAndPublishMs', async () => { now = 150; });
    timing.native(0, { networkTransferMs: 80, hashAndPublishMs: 50 });
    timing.native(1, { networkTransferMs: 100, hashAndPublishMs: 30 });
    now = 250;
    expect(timing.finish('complete', 1_000_000n)).toEqual({
      handshakeMs: 20, networkTransferMs: 180, hashAndPublishMs: 80,
      fileCount: 2, effectiveMBps: 4, transport: 'Direct LAN HTTP', status: 'complete',
    });
  });

  it('records failed stages and partial throughput, ignoring invalid native measurements', async () => {
    let now = 100;
    const timing = new TransferTiming(() => now);
    timing.handshakeComplete(1);
    await expect(timing.measure(0, 'hashAndPublishMs', async () => { now = 125; throw new Error('disk full'); })).rejects.toThrow('disk full');
    timing.native(0, { networkTransferMs: NaN, hashAndPublishMs: -1 });
    const result = timing.finish('failed', 250_000n);
    expect(result).toMatchObject({ handshakeMs: 0, networkTransferMs: 0, hashAndPublishMs: 25, effectiveMBps: 10, status: 'failed' });
    expect(Object.values(result).filter((value) => typeof value === 'number').every((value) => Number.isFinite(value) && value >= 0)).toBe(true);
  });

  it('retains the offered file count when the handshake fails before selection', () => {
    let now = 0; const timing = new TransferTiming(() => now, 48);
    now = 40;
    expect(timing.finish('failed', 0n)).toMatchObject({ fileCount: 48, handshakeMs: 40, networkTransferMs: 0, hashAndPublishMs: 0 });
  });

  it('retains actual native execution details and sums read/write worker timings', () => {
    const timing = new TransferTiming(() => 10);
    timing.native(0, { networkTransferMs: 80, hashAndPublishMs: 50, execution: { path: 'kotlin-range-download', streams: 4, bufferBytes: 262144, networkReadMs: 75, diskWriteMs: 20, bytesPerSecond: 0 } });
    timing.native(1, { networkTransferMs: 100, hashAndPublishMs: 30, execution: { path: 'kotlin-range-download', streams: 4, bufferBytes: 262144, networkReadMs: 95, diskWriteMs: 10, bytesPerSecond: 0 } });
    const summary = timing.finish('complete', 100n);
    expect(summary.executions).toEqual([{ path: 'kotlin-range-download', streams: 4, bufferBytes: 262144, networkReadMs: 170, diskWriteMs: 30, bytesPerSecond: 0 }]);
    expect(JSON.parse(diagnosticsPayload(diagnosticSummary({ devices: [], serverUrl: '', lastTransferTiming: summary } as unknown as ClientSnapshot, [], false))).lastTransferTiming.executions).toEqual(summary.executions);
  });

  it('keeps the last result in diagnostics without filenames or persistence', () => {
    const timing = new TransferTiming(() => 0); timing.handshakeComplete(1);
    const lastTransferTiming = timing.finish('failed', 0n);
    const summary = diagnosticSummary({ devices: [], serverUrl: '', lastTransferTiming } as unknown as ClientSnapshot, [], false);
    expect(JSON.parse(diagnosticsPayload(summary)).lastTransferTiming).toEqual(lastTransferTiming);
    expect(Object.keys(lastTransferTiming).sort()).toEqual(['effectiveMBps', 'fileCount', 'handshakeMs', 'hashAndPublishMs', 'networkTransferMs', 'status', 'transport']);
  });
});
