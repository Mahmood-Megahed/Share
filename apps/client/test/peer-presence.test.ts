import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Device } from '@lantern/client-sdk';
import { PeerPresence } from '../src/peer-presence';

const device: Device = { id: '00000000-0000-4000-8000-000000000001', name: 'Phone', type: 'phone', os: 'Android' };
afterEach(() => vi.useRealTimers());

describe('peer disconnect grace', () => {
  it('never publishes the local device ID, including a cached self peer after reconnect', () => {
    vi.useFakeTimers();
    const publish = vi.fn(); const presence = new PeerPresence(publish);
    const self = { ...device, id: '00000000-0000-4000-8000-000000000002', name: 'Windows desktop' };
    presence.update([self, device]); publish.mockClear();
    presence.update([self, device], self.id);
    presence.update([self], self.id);
    vi.advanceTimersByTime(3000);
    expect(publish.mock.calls.every(([devices]) => devices.every((peer: Device) => peer.id !== self.id))).toBe(true);
    expect(publish).toHaveBeenLastCalledWith([]); presence.clear();
  });

  it('retains self-exclusion through snapshots without a local ID and clear/reconnect', () => {
    const publish = vi.fn(); const presence = new PeerPresence(publish);
    presence.update([device], device.id);
    presence.update([device]);
    presence.clear(); presence.update([device]);
    expect(publish.mock.calls.every(([devices]) => devices.length === 0)).toBe(true);
    presence.clear();
  });

  it('retains a peer through a brief loss and cancels removal on same-ID upsert', () => {
    vi.useFakeTimers();
    const publish = vi.fn(); const presence = new PeerPresence(publish);
    presence.update([device]); presence.update([]);
    vi.advanceTimersByTime(2000);
    expect(publish.mock.calls.every(([devices]) => devices.length === 1)).toBe(true);
    presence.update([{ ...device, name: 'Reconnected phone' }]);
    vi.advanceTimersByTime(3000);
    expect(publish).toHaveBeenLastCalledWith([{ ...device, name: 'Reconnected phone' }]);
    expect(publish.mock.calls.every(([devices]) => devices.length === 1)).toBe(true);
    presence.clear();
  });

  it('removes a truly absent peer after 2.5 seconds without extending the deadline on repeated snapshots', () => {
    vi.useFakeTimers();
    const publish = vi.fn(); const presence = new PeerPresence(publish);
    presence.update([device]); presence.update([]); vi.advanceTimersByTime(2000); presence.update([]);
    vi.advanceTimersByTime(499); expect(publish).toHaveBeenLastCalledWith([device]);
    vi.advanceTimersByTime(1); expect(publish).toHaveBeenLastCalledWith([]);
    presence.clear();
  });

  it('cancels delayed removals on stop', () => {
    vi.useFakeTimers();
    const publish = vi.fn(); const presence = new PeerPresence(publish);
    presence.update([device]); presence.update([]); presence.clear(); publish.mockClear();
    vi.advanceTimersByTime(5000); expect(publish).not.toHaveBeenCalled();
  });
});
