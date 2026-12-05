// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientRuntime, shouldAutoAcceptTrusted } from '../src/runtime';

const runtimes: ClientRuntime[] = [];
function runtime(): ClientRuntime {
  const value = new ClientRuntime();
  runtimes.push(value);
  return value;
}
afterEach(() => {
  for (const value of runtimes.splice(0)) value.stop();
  vi.useRealTimers();
});

function message(value: ClientRuntime, code: string): void {
  (value as unknown as { message(message: unknown): void }).message({ version: 1, type: 'error', code, message: 'Pairing failed' });
}

describe('client runtime pairing and trusted auto-accept', () => {
  it('clears pairing waiting state immediately on server error', () => {
    const value = runtime();
    value.joinPairCode('0427');
    expect(value.getSnapshot().pairPending).not.toBeNull();
    message(value, 'PAIR_REJECTED');
    expect(value.getSnapshot().pairPending).toBeNull();
    expect(value.getSnapshot().pairMessage).toBe('pairRejected');
  });

  it('clears pairing waiting state after the 15 second safety timeout', () => {
    vi.useFakeTimers();
    const value = runtime();
    value.joinPairCode('0427');
    vi.advanceTimersByTime(15_000);
    expect(value.getSnapshot().pairPending).toBeNull();
    expect(value.getSnapshot().pairMessage).toBe('pairUnavailable');
  });

  it('auto-accepts only when enabled and the peer is verified trusted', () => {
    expect(shouldAutoAcceptTrusted(true, true)).toBe(true);
    expect(shouldAutoAcceptTrusted(false, true)).toBe(false);
    expect(shouldAutoAcceptTrusted(undefined, true)).toBe(false);
    expect(shouldAutoAcceptTrusted(true, false)).toBe(false);
  });
});
