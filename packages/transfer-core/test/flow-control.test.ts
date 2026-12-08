import { describe, expect, it, vi } from 'vitest';
import { maxFrameSize, AdaptiveChunkSizer, waitForCapacity, sendWithBackpressure } from '../src/flow-control.js';
import type { TransferChannel } from '../src/types.js';

class FakeChannel extends EventTarget {
  readyState: TransferChannel['readyState'] = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  sent: ArrayBuffer[] = [];
  send = vi.fn((frame: ArrayBuffer) => { this.sent.push(frame); });
  close = vi.fn(() => { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); });
}
const channel = () => new FakeChannel();

describe('flow control', () => {
  it('caps total frames and normalizes unavailable and unlimited SCTP sizes', () => {
    expect(maxFrameSize(undefined)).toBe(65_536);
    expect(maxFrameSize(0)).toBe(65_536);
    expect(maxFrameSize(65_536, 60_000)).toBe(60_000);
    expect(maxFrameSize(900_000)).toBe(65_536);
    expect(() => maxFrameSize(47)).toThrow();
  });

  it('uses the safe fallback and clamps payloads after the 48-byte header', () => {
    expect(maxFrameSize(undefined) - 48).toBe(65_488);
    expect(maxFrameSize(16_384) - 48).toBe(16_336);
    expect(maxFrameSize(512 * 1024) - 48).toBe(65_488);
  });

  it('adapts down to a 16 KiB congestion target without crossing the transport cap', () => {
    const sizer = new AdaptiveChunkSizer(65_488);
    for (let index = 0; index < 16; index++) sizer.observe({ bufferedAmount: 1_048_576, waitedMs: 150 });
    expect(sizer.nextSize(300_000n)).toBe(16_384);
    sizer.setMaximum(10_000);
    expect(sizer.nextSize(300_000n)).toBe(10_000);
  });

  it('stays below the safe frame cap and reduces only under sustained high pressure', () => {
    const sizer = new AdaptiveChunkSizer(65_488);
    expect(sizer.nextSize(300_000n)).toBe(65_488);
    for (let i = 0; i < 8; i++) sizer.observe({ bufferedAmount: 1, waitedMs: 0 });
    expect(sizer.nextSize(300_000n)).toBe(65_488);
    sizer.observe({ bufferedAmount: 900_000, waitedMs: 10 });
    expect(sizer.nextSize(300_000n)).toBe(65_488);
    sizer.observe({ bufferedAmount: 1_900_000, waitedMs: 100 });
    expect(sizer.nextSize(300_000n)).toBe(32_744);
  });

  it('uses a 2 MiB send ceiling and 512 KiB low-water threshold by default', async () => {
    const dc = channel();
    dc.bufferedAmount = 2 * 1024 * 1024;
    const waiting = waitForCapacity(dc, 100, { timeoutMs: 300 });
    expect(dc.bufferedAmountLowThreshold).toBe(512 * 1024);
    dc.bufferedAmount = 0;
    dc.dispatchEvent(new Event('bufferedamountlow'));
    await expect(waiting).resolves.toBeGreaterThanOrEqual(0);
  });

  it('never emits a nonfinal chunk below 1 KiB and waits for insufficient credit', () => {
    const sizer = new AdaptiveChunkSizer(32_000);
    expect(sizer.nextSize(50_000n, 500)).toBe(0);
    expect(sizer.nextSize(50_000n, 2_000)).toBe(2_000);
    expect(sizer.nextSize(500n, 500)).toBe(500);
  });

  it('waits for low-watermark drain, sends only after capacity exists, and honors abort', async () => {
    const dc = channel();
    dc.bufferedAmount = 1_048_000;
    const send = sendWithBackpressure(dc, new ArrayBuffer(100), { timeoutMs: 300 });
    dc.bufferedAmount = 10;
    dc.dispatchEvent(new Event('bufferedamountlow'));
    await expect(send).resolves.toBeGreaterThanOrEqual(0);
    expect(dc.send).toHaveBeenCalledOnce();

    const controller = new AbortController();
    dc.bufferedAmount = 2 * 1024 * 1024;
    const waiting = waitForCapacity(dc, 100, { signal: controller.signal, timeoutMs: 300 });
    controller.abort();
    await expect(waiting).rejects.toThrow();
  });
});

it('recovers when a WebView misses the low-water event', async () => {
  const dc = channel(); dc.bufferedAmount = 1_048_576;
  const waiting = waitForCapacity(dc, 65_536, { timeoutMs: 500 }); dc.bufferedAmount = 0;
  await expect(waiting).resolves.toBeGreaterThanOrEqual(0);
});
