import { afterEach, expect, it, vi } from 'vitest';
import { StallWatchdog } from '../src/stall-watchdog.js';

afterEach(() => vi.useRealTimers());
it('expires only after zero byte progress and releases its timer on dispose', async () => {
  vi.useFakeTimers();
  let stalls = 0;
  const watchdog = new StallWatchdog(() => stalls++, 80);
  watchdog.progress(0);
  await vi.advanceTimersByTimeAsync(50);
  watchdog.progress(10);
  await vi.advanceTimersByTimeAsync(50);
  expect(stalls).toBe(0);
  watchdog.progress(10);
  await vi.advanceTimersByTimeAsync(30);
  expect(stalls).toBe(1);
  watchdog.dispose();
  expect(vi.getTimerCount()).toBe(0);
});
it('suspends for user pause and starts a fresh window on resume', async () => {
  vi.useFakeTimers(); let stalls = 0;
  const watchdog = new StallWatchdog(() => stalls++, 80);
  watchdog.setPaused(true); await vi.advanceTimersByTimeAsync(800);
  expect(stalls).toBe(0); expect(vi.getTimerCount()).toBe(0);
  watchdog.setPaused(false); await vi.advanceTimersByTimeAsync(79); expect(stalls).toBe(0);
  await vi.advanceTimersByTimeAsync(1); expect(stalls).toBe(1); watchdog.dispose(); expect(vi.getTimerCount()).toBe(0);
});
it('disposes without firing on completion or cancellation', async () => {
  vi.useFakeTimers();
  let stalls = 0;
  const watchdog = new StallWatchdog(() => stalls++, 80);
  watchdog.dispose();
  await vi.advanceTimersByTimeAsync(160);
  expect(stalls).toBe(0); expect(vi.getTimerCount()).toBe(0);
});
