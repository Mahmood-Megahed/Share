import { createHash } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { BytePacer, pacingTransform } from '../src/stream-pacing.js';

afterEach(() => vi.useRealTimers());
it('bypasses the transform entirely for Unlimited', () => {
  expect(pacingTransform(0)).toBeUndefined();
});
it('paces bytes across concurrent streams without altering SHA-256 or leaving timers', async () => {
  vi.useFakeTimers();
  const bytes = Buffer.alloc(4000, 37); const output: Buffer[] = [];
  const pacer = new BytePacer(10_000);
  const transfer = (data: Buffer) => pipeline(Readable.from([data]), pacingTransform(10_000, pacer)!, new Writable({ write(chunk: Buffer, _encoding, done) { output.push(chunk); done(); } }));
  let finished = false;
  const done = Promise.all([transfer(bytes.subarray(0, 2000)), transfer(bytes.subarray(2000))]).then(() => { finished = true; });
  await vi.advanceTimersByTimeAsync(399); expect(finished).toBe(false);
  await vi.advanceTimersByTimeAsync(1); await done;
  expect(createHash('sha256').update(Buffer.concat(output)).digest('hex')).toBe(createHash('sha256').update(bytes).digest('hex'));
  expect(vi.getTimerCount()).toBe(0);
});
it('cancels a pending pacing delay without retaining a timer', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const done = pipeline(Readable.from([Buffer.alloc(4000)]), pacingTransform(1)!, new Writable({ write(_chunk, _encoding, callback) { callback(); } }), { signal: controller.signal });
  const failure = expect(done).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(0); controller.abort(); await failure;
  expect(vi.getTimerCount()).toBe(0);
});
