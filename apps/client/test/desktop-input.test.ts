// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keepScreenAwake, watchDesktopInput } from '../src/desktop-input';
import { sourcePreview } from '../src/sources';

const disposers: Array<() => void> = [];
afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); document.body.replaceChildren(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function setup(busy = false) {
  const handlers = { busy, files: vi.fn(), text: vi.fn(), dragging: vi.fn(), error: vi.fn() };
  disposers.push(watchDesktopInput(handlers)); return handlers;
}
function paste(target: EventTarget, files: File[] = [], text = '') {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { files, items: [], getData: () => text } });
  target.dispatchEvent(event); return event;
}
describe('global paste and drop', () => {
  it('names PNG clipboard images deterministically and stages a real File', () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 5, 9, 8, 7));
    try {
      const handlers = setup();
      const event = new Event('paste', { cancelable: true });
      const image = new File(['pixels'], 'image.png', { type: 'image/png' });
      Object.defineProperty(event, 'clipboardData', { value: { files: [], items: [{ kind: 'file', type: 'image/png', getAsFile: () => image }], getData: () => 'caption' } });
      window.dispatchEvent(event);
      const tree = handlers.files.mock.calls[0]?.[0];
      expect(tree.manifest.entries[0].path).toBe('clipboard-20261205-090807.png');
      const file = sourcePreview(tree.sources[0]);
      expect(file).toBeInstanceOf(File);
      expect(file).toMatchObject({ name: 'clipboard-20261205-090807.png', type: 'image/png', size: 6 });
      expect(event.defaultPrevented).toBe(true); expect(handlers.text).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it('stages screenshots ahead of their text representation', () => {
    const handlers = setup();
    expect(paste(window, [new File(['pixels'], 'Screenshot.png', { type: 'image/png' })], 'caption').defaultPrevented).toBe(true);
    expect(handlers.files.mock.calls[0]?.[0].manifest.entries[0]?.path).toMatch(/^clipboard-[0-9]{8}-[0-9]{6}\.png$/u);
    expect(handlers.text).not.toHaveBeenCalled();
  });
  it('opens the text composer with the unmodified URL', () => {
    const handlers = setup(); paste(document.body, [], 'https://example.com/path');
    expect(handlers.text).toHaveBeenCalledWith('https://example.com/path');
  });
  it.each(['input', 'textarea', 'div'])('preserves paste while typing in %s', (tag) => {
    const handlers = setup(); const field = document.createElement(tag);
    if (tag === 'div') field.setAttribute('contenteditable', 'true');
    document.body.append(field); expect(paste(field, [], 'typing').defaultPrevented).toBe(false);
    expect(handlers.text).not.toHaveBeenCalled(); expect(handlers.files).not.toHaveBeenCalled();
  });
  it('ignores paste during a transfer', () => { const handlers = setup(true); paste(window, [], 'busy'); expect(handlers.text).not.toHaveBeenCalled(); });
  it('handles drops outside the app root and clears the overlay', async () => {
    const handlers = setup(); const data = { types: ['Files'], items: [], files: [new File(['a'], 'a.txt')] };
    for (const type of ['dragenter', 'drop']) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: data }); window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
    await vi.waitFor(() => expect(handlers.files).toHaveBeenCalledOnce());
    expect(handlers.dragging).toHaveBeenLastCalledWith(false);
  });
});
describe('screen wake lock', () => {
  it('releases requests that resolve after cancellation', async () => {
    let resolve: ((value: WakeLockSentinel) => void) | undefined;
    const release = vi.fn(async () => {});
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.stubGlobal('navigator', { wakeLock: { request: vi.fn(() => new Promise<WakeLockSentinel>((done) => { resolve = done; })) } });
    const stop = keepScreenAwake(); stop();
    resolve?.({ release, released: false } as unknown as WakeLockSentinel);
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  });
  it('ignores denial and releases acquired locks on completion', async () => {
    const release = vi.fn(async () => {});
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const request = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValue({ release, released: false });
    vi.stubGlobal('navigator', { wakeLock: { request } });
    const stop = keepScreenAwake(); await Promise.resolve();
    document.dispatchEvent(new Event('visibilitychange')); await Promise.resolve(); stop();
    expect(release).toHaveBeenCalledOnce();
  });
});
