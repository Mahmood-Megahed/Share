import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';
import { PRESENCE_TIMEOUT_MS } from '@lantern/protocol';
import { KEY, OTHER_KEY, connect, expectError, offer, registered, startServer } from './helpers.js';

describe('discovery and presence over real WebSockets', () => {
  it('welcomes, discovers, renames and announces departing local devices', async () => {
    const { server, url } = await startServer();
    const a = await registered(url, 'Alpha');
    expect((await a.client.wait('presence')).devices).toEqual([]);
    const b = await registered(url, 'Beta');
    expect((await b.client.wait('presence')).devices).toEqual([expect.objectContaining({ id: a.id, name: 'Alpha' })]);
    expect(await a.client.wait('device.upsert')).toMatchObject({ device: { id: b.id, name: 'Beta' } });
    b.client.send({ version: 1, type: 'rename', name: 'Renamed' });
    expect(await b.client.wait('device.upsert')).toMatchObject({ device: { id: b.id, name: 'Renamed' } });
    expect(await a.client.wait('device.upsert')).toMatchObject({ device: { id: b.id, name: 'Renamed' } });
    b.client.socket.close(1000, 'Leaving');
    expect(await a.client.wait('device.left')).toMatchObject({ deviceId: b.id });
    await b.client.closed;
    expect(server.hub.size).toBe(1);
    expect(server.hub.countAddress('127.0.0.1')).toBe(1);
  });

  it('replaces a stale connection when the same stable device ID reconnects', async () => {
    const { server, url } = await startServer();
    const observer = await registered(url, 'Observer');
    const deviceId = '62345678-1234-4123-8123-123456789012';
    const first = await connect(url);
    first.socket.send(JSON.stringify({ version: 1, type: 'register', deviceId, device: { name: 'Browser', type: 'desktop', os: 'Test' } }));
    expect((await first.wait('welcome')).self.id).toBe(deviceId);
    await observer.client.wait('device.upsert', (message) => message.device.id === deviceId);

    const replacement = await connect(url);
    replacement.socket.send(JSON.stringify({ version: 1, type: 'register', deviceId, device: { name: 'Browser', type: 'desktop', os: 'Test' } }));
    expect((await replacement.wait('welcome')).self.id).toBe(deviceId);
    await expect(first.closed).resolves.toMatchObject({ code: 1000 });
    expect(await observer.client.wait('device.left')).toMatchObject({ deviceId });
    expect(await observer.client.wait('device.upsert')).toMatchObject({ device: { id: deviceId, name: 'Browser' } });
    expect(server.hub.size).toBe(2);
    expect((await replacement.wait('presence')).devices.map((device) => device.id)).toEqual([observer.id]);
    // The old close callback must not evict the new owner of the same ID.
    replacement.send({ version: 1, type: 'rename', name: 'Fresh desktop' });
    expect(await observer.client.wait('device.upsert', (message) => message.device.name === 'Fresh desktop')).toMatchObject({ device: { id: deviceId } });
    await replacement.barrier(); expect(server.hub.size).toBe(2);
  });

  it('removes a trusted-only device from subnet visibility in both directions', async () => {
    const { url } = await startServer();
    const a = await registered(url, 'Private');
    const b = await registered(url, 'Network peer');
    await a.client.wait('device.upsert', (message) => message.device.id === b.id);
    b.client.send({ version: 1, type: 'visibility.set', visibility: 'trusted' });
    expect(await a.client.wait('device.left')).toMatchObject({ deviceId: b.id });
    expect(await b.client.wait('device.left')).toMatchObject({ deviceId: a.id });
    a.client.send(offer(b.id));
    await expectError(a.client, 'PEER_UNAVAILABLE');
  });

  it('never discloses unrelated peer IDs through visibility or trust deltas', async () => {
    const { url } = await startServer();
    const a = await registered(url, 'A', KEY);
    const b = await registered(url, 'B', OTHER_KEY);
    await Promise.all([a.client.wait('presence'), b.client.wait('presence')]);
    const beforeA = a.client.messages.length; const beforeB = b.client.messages.length;
    a.client.send({ version: 1, type: 'visibility.set', visibility: 'trusted' });
    a.client.send({ version: 1, type: 'trusted.set', trustedTokens: [] });
    await a.client.barrier(); await b.client.barrier();
    expect(a.client.messages.slice(beforeA).some((message) => message.type === 'device.left' || message.type === 'device.upsert')).toBe(false);
    expect(b.client.messages.slice(beforeB).some((message) => message.type === 'device.left' || message.type === 'device.upsert')).toBe(false);
    a.client.socket.close(); await a.client.closed; await b.client.barrier();
    expect(b.client.messages.some((message) => message.type === 'device.left')).toBe(false);
  });

  it('only removes previously visible IDs once when trust is forgotten', async () => {
    const { url } = await startServer({ DISCOVERY_MODE: 'paired' });
    const a = await connect(url); const b = await connect(url); const stranger = await registered(url, 'Hidden');
    const trustedTokens = ['a'.repeat(43)];
    for (const [client, name] of [[a, 'A'], [b, 'B']] as const) {
      client.send({ version: 1, type: 'register', device: { name, type: 'laptop', os: 'Test' }, visibility: 'trusted', trustedTokens });
      await client.wait('welcome');
    }
    const aId = (await a.wait('presence')).devices; expect(aId).toEqual([]);
    const bPresence = await b.wait('presence'); const bId = (await a.wait('device.upsert')).device.id;
    expect(bPresence.devices).toHaveLength(1);
    const beforeA = a.messages.length; const beforeB = b.messages.length;
    a.send({ version: 1, type: 'trusted.set', trustedTokens: [] }); await a.barrier(); await b.barrier();
    a.send({ version: 1, type: 'trusted.set', trustedTokens: [] }); await a.barrier(); await b.barrier();
    expect(a.messages.slice(beforeA).filter((message) => message.type === 'device.left')).toEqual([{ version: 1, type: 'device.left', deviceId: bId }]);
    expect(b.messages.slice(beforeB).filter((message) => message.type === 'device.left')).toHaveLength(1);
    expect(stranger.client.messages.some((message) => message.type === 'device.left' || message.type === 'device.upsert')).toBe(false);
  });

  it('isolates discovery keys and only publishes matching-key devices', async () => {
    const { url } = await startServer();
    const a = await registered(url, 'Alpha', KEY);
    const b = await registered(url, 'Beta', OTHER_KEY);
    const c = await registered(url, 'Gamma', KEY);
    expect((await a.client.wait('presence')).devices).toEqual([]);
    expect((await b.client.wait('presence')).devices).toEqual([]);
    expect((await c.client.wait('presence')).devices.map((device) => device.id)).toEqual([a.id]);
    expect(await a.client.wait('device.upsert')).toMatchObject({ device: { id: c.id } });
    a.client.send(offer(b.id));
    await expectError(a.client, 'PEER_UNAVAILABLE');
    await b.client.barrier();
    expect(b.client.messages.filter((message) => ['device.upsert', 'signal.offer'].includes(message.type))).toEqual([]);
  });

  it('does not auto-discover or authorize arbitrary peers in paired mode', async () => {
    const { url } = await startServer({ DISCOVERY_MODE: 'paired' });
    const a = await registered(url, 'Alpha');
    const b = await registered(url, 'Beta');
    expect((await a.client.wait('presence')).devices).toEqual([]);
    expect((await b.client.wait('presence')).devices).toEqual([]);
    a.client.send(offer(b.id));
    await expectError(a.client, 'PEER_UNAVAILABLE');
    await b.client.barrier();
    expect(b.client.messages.some((message) => message.type === 'device.upsert' || message.type === 'signal.offer')).toBe(false);
  });

  it('requires registration and rejects repeated registration', async () => {
    const { url } = await startServer();
    const client = await connect(url);
    client.send({ version: 1, type: 'heartbeat' });
    await expectError(client, 'NOT_REGISTERED');
    await client.register('Alpha');
    client.send({ version: 1, type: 'register', device: { name: 'Again', type: 'unknown', os: 'Test' } });
    await expectError(client, 'ALREADY_REGISTERED');
    await client.barrier();
    expect(client.messages.filter((message) => message.type === 'welcome')).toHaveLength(1);
  });

  it('expires presence within two seconds using a controlled sweep, while retaining a heartbeating observer', async () => {
    const began = performance.now();
    const { server, url } = await startServer();
    const a = await registered(url, 'Observer');
    const b = await registered(url, 'Silent');
    b.client.stopHeartbeat();
    const sweepAt = Date.now() + PRESENCE_TIMEOUT_MS + 1;
    // Advance only Date.now for a real heartbeat; WebSocket timers stay real.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(sweepAt);
    try { await a.client.barrier(); } finally { clock.mockRestore(); }
    server.hub.sweep(sweepAt);
    expect(await a.client.wait('device.left')).toMatchObject({ deviceId: b.id });
    expect((await b.client.closed).code).toBe(1001);
    expect(server.hub.size).toBe(1);
    expect(performance.now() - began).toBeLessThan(2000);
  });

  it('expires an unregistered socket using the join deadline', async () => {
    const { server, url } = await startServer();
    const client = await connect(url);
    server.hub.sweep(Date.now() + 5001);
    expect((await client.closed).code).toBe(1001);
    expect(server.hub.size).toBe(0);
  });

  it('enforces room capacity without stopping existing members', async () => {
    const { url } = await startServer({ MAX_ROOM_SIZE: '2' });
    const a = await registered(url, 'Alpha');
    await registered(url, 'Beta');
    const c = await connect(url);
    c.send({ version: 1, type: 'register', device: { name: 'Gamma', type: 'phone', os: 'Test' } });
    await expectError(c, 'CAPACITY');
    expect(c.messages.some((message) => message.type === 'welcome')).toBe(false);
    await a.client.barrier();
    // A rejected room registration can explicitly opt into a different discovery key.
    await c.register('Gamma', OTHER_KEY);
    expect((await c.wait('presence')).devices).toEqual([]);
  });
});
