import { describe, expect, it } from 'vitest';
import { HttpPauseController, HttpFileProgress, runHttpFiles } from '@lantern/transfer-core';

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const files = (sizes: number[]) => sizes.map((size, fileIndex) => ({ fileIndex, size: String(size) }));

describe('HTTP file pipeline', () => {
  it('fills four streams and replaces a completed worker without waiting for its siblings', async () => {
    const gates = Array.from({ length: 6 }, deferred);
    const started: number[] = []; let active = 0, peak = 0;
    const run = runHttpFiles(files([1, 1, 1, 1, 1, 1]), new AbortController().signal, new HttpPauseController(), async (file) => {
      started.push(file.fileIndex); peak = Math.max(peak, ++active);
      await gates[file.fileIndex]!.promise; active--;
    });
    await Promise.resolve(); await Promise.resolve();
    expect(started).toEqual([0, 1, 2, 3]);
    gates[1]!.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual([0, 1, 2, 3, 4]); expect(peak).toBe(4);
    gates.forEach((gate) => gate.resolve()); await run;
    expect(started).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('drains small streams before a 16 MiB file and runs that file alone', async () => {
    let active = 0; const concurrency: number[] = [];
    await runHttpFiles(files([1, 1, 16 * 1024 * 1024, 1, 1]), new AbortController().signal, new HttpPauseController(), async (file) => {
      active++; concurrency[file.fileIndex] = active;
      await new Promise((resolve) => setTimeout(resolve, 0)); active--;
    });
    expect(concurrency).toEqual([1, 2, 1, 1, 2]);
  });

  it('holds queued files during pause and starts them after resume', async () => {
    const pause = new HttpPauseController(); pause.setPaused(true);
    const started: number[] = [];
    const run = runHttpFiles(files([1, 1]), new AbortController().signal, pause, async (file) => { started.push(file.fileIndex); });
    await Promise.resolve(); expect(started).toEqual([]);
    pause.setPaused(false); await run; expect(started).toEqual([0, 1]);
  });

  it('finishes healthy files after a failed file and reports only failed indices for retry', async () => {
    const completed: number[] = []; const failed: number[] = [];
    await runHttpFiles(files([1, 1, 1, 1, 1, 1]), new AbortController().signal, new HttpPauseController(), async (file) => {
      if (file.fileIndex === 1 || file.fileIndex === 4) throw new Error('Source unavailable');
      completed.push(file.fileIndex);
    }, 4, (file) => { failed.push(file.fileIndex); });
    expect(completed.sort()).toEqual([0, 2, 3, 5]); expect(failed.sort()).toEqual([1, 4]);
  });

  it('aborts sibling streams on failure and waits for their cleanup before rejecting', async () => {
    const gate = deferred(); const cleaned: number[] = [];
    const run = runHttpFiles(files([1, 1, 1, 1, 1]), new AbortController().signal, new HttpPauseController(), async (file, signal) => {
      if (file.fileIndex === 0) { await gate.promise; throw new Error('disk failed'); }
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => { cleaned.push(file.fileIndex); resolve(); }, { once: true }));
    });
    await Promise.resolve(); await Promise.resolve(); gate.resolve();
    await expect(run).rejects.toThrow('disk failed'); expect(cleaned.sort()).toEqual([1, 2, 3]);
  });
});

it('sums concurrent progress once per file, ignores stale events and completes in any order', () => {
  const progress = new HttpFileProgress([{ fileIndex: 2, size: '100' }, { fileIndex: 7, size: '200' }]);
  expect(progress.update(2, 40n)).toBe(40n); expect(progress.update(7, 50n)).toBe(90n);
  expect(progress.update(2, 20n)).toBe(90n); expect(progress.update(7, 201n)).toBe(90n);
  expect(progress.complete(7)).toBe(240n); expect(progress.verifiedFiles).toBe(1);
  expect(progress.update(7, 10n)).toBe(240n); expect(progress.complete(7)).toBe(240n);
  expect(progress.complete(2)).toBe(300n); expect(progress.verifiedFiles).toBe(2);
});

it('cancels all active workers while paused and never launches queued files', async () => {
  const controller = new AbortController(); const pause = new HttpPauseController();
  const started: number[] = []; const cleaned: number[] = [];
  const run = runHttpFiles(files([1, 1, 1, 1, 1, 1]), controller.signal, pause, async (file, signal) => {
    started.push(file.fileIndex);
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => { cleaned.push(file.fileIndex); resolve(); }, { once: true }));
  });
  await Promise.resolve(); await Promise.resolve(); pause.setPaused(true); controller.abort(new Error('cancelled'));
  await expect(run).rejects.toThrow('cancelled'); expect(started).toEqual([0, 1, 2, 3]); expect(cleaned).toEqual([0, 1, 2, 3]);
});
