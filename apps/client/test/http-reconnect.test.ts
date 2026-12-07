import { afterEach, expect, it, vi } from 'vitest';
import { HttpNetworkError, HttpPauseController, reconnectHttp } from '@lantern/transfer-core';

afterEach(() => vi.useRealTimers());
it('bounds reconnection to four retries at 1, 2, 4 and 6 seconds without resetting the budget', async () => {
  vi.useFakeTimers(); const attempts: number[] = []; const states: boolean[] = [];
  const result = reconnectHttp(new AbortController().signal, new HttpPauseController(), async () => { attempts.push(Date.now()); throw new HttpNetworkError('Wi-Fi unavailable'); }, (value) => states.push(value));
  const rejected = expect(result).rejects.toThrow('Wi-Fi unavailable');
  await vi.runAllTimersAsync(); await rejected;
  expect(attempts.map((time) => time - attempts[0]!)).toEqual([0, 1000, 3000, 7000, 13000]);
  expect(states).toEqual([true, true, true, true, false]); expect(vi.getTimerCount()).toBe(0);
});
it.each(['SHA-256 mismatch', 'Not enough storage: 0 bytes', 'Invalid resume response', 'Source ended early'])('does not reconnect a permanent failure: %s', async (message) => {
  vi.useFakeTimers(); let attempts = 0; const states: boolean[] = [];
  await expect(reconnectHttp(new AbortController().signal, new HttpPauseController(), async () => { attempts++; throw new Error(message); }, (value) => states.push(value))).rejects.toThrow(message);
  expect(attempts).toBe(1); expect(states).toEqual([false]); expect(vi.getTimerCount()).toBe(0);
});
it('cancels immediately during reconnect backoff and clears its timer', async () => {
  vi.useFakeTimers(); const controller = new AbortController(); let attempts = 0;
  const result = reconnectHttp(controller.signal, new HttpPauseController(), async () => { attempts++; throw new HttpNetworkError('Reset'); });
  const rejected = expect(result).rejects.toThrow('User cancelled'); await vi.advanceTimersByTimeAsync(0);
  controller.abort(new Error('User cancelled')); await rejected;
  expect(attempts).toBe(1); expect(vi.getTimerCount()).toBe(0);
});
it('aborts reconnect backoff on Pause and preserves progress until Resume', async () => {
  vi.useFakeTimers(); const pause = new HttpPauseController(); let attempts = 0; const offsets: number[] = []; let retained = 0;
  const result = reconnectHttp(new AbortController().signal, pause, async () => { offsets.push(retained); if (++attempts === 1) { retained = 65536; throw new HttpNetworkError('Reset'); } return retained; });
  await vi.advanceTimersByTimeAsync(0); pause.setPaused(true); await vi.advanceTimersByTimeAsync(20000);
  expect(attempts).toBe(1); expect(vi.getTimerCount()).toBe(0);
  pause.setPaused(false); expect(await result).toBe(65536); expect(offsets).toEqual([0, 65536]);
});
