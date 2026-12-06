import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createSignalingServer } from '../../signaling/src/server.js';
import { loadConfig } from '../../signaling/src/config.js';
import { watchWake } from '../src/wake.js';

const mdns = vi.hoisted(() => ({ publish: vi.fn(() => ({ on: vi.fn() })), destroy: vi.fn(), unpublish: vi.fn((done: () => void) => done()), addresses: vi.fn(() => ['192.168.1.10']) }));
vi.mock('bonjour-service', () => ({ Bonjour: class { publish = mdns.publish; destroy = mdns.destroy; unpublishAll = mdns.unpublish; } }));
vi.mock('../../signaling/src/lan-addresses.js', () => ({ rankedLanIpv4: mdns.addresses }));
it('re-evaluates LAN interfaces and republishes discovery on a debounced powerMonitor wake before notifying the renderer', async () => {
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'production', HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'false' }));
  await server.listen(); const monitor = new EventEmitter(), notify = vi.fn();
  vi.useFakeTimers(); const stop = watchWake(monitor, () => server.refreshNetwork(), notify);
  try {
    expect(mdns.publish).toHaveBeenCalledOnce(); mdns.addresses.mockReturnValue(['10.0.0.8']);
    monitor.emit('resume'); monitor.emit('unlock-screen'); await vi.advanceTimersByTimeAsync(500);
    expect(mdns.publish).toHaveBeenCalledTimes(2); expect(mdns.unpublish).toHaveBeenCalledOnce(); expect(mdns.destroy).toHaveBeenCalledOnce();
    expect(mdns.publish.mock.calls.at(-1)).toEqual([expect.objectContaining({ txt: expect.objectContaining({ addresses: '10.0.0.8' }) })]);
    expect(notify).toHaveBeenCalledOnce(); expect(server.http.listening).toBe(true);
  } finally { stop(); vi.useRealTimers(); await server.close(); }
});
