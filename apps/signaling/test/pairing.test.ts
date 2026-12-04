import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { expectError, offer, registered, startServer, type TestClient } from './helpers.js';

async function ticket(owner: TestClient) {
  owner.send({ version: 1, type: 'pair.create' });
  return owner.wait('pair.created');
}

async function pending(owner: TestClient, joiner: TestClient, credential: { code: string } | { token: string }) {
  joiner.send({ version: 1, type: 'pair.join', ...credential });
  const request = await owner.wait('pair.request');
  expect(await joiner.wait('pair.pending')).toMatchObject({ requestId: request.requestId, expiresAt: request.expiresAt });
  return request;
}

async function keepAliveAt(clients: TestClient[], at: number): Promise<void> {
  // No fake timers: refresh presence via real sockets at a controlled timestamp.
  const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
  try { await Promise.all(clients.map((client) => client.barrier())); } finally { clock.mockRestore(); }
}

describe('explicit pairing', () => {
  it.each(['code', 'token'] as const)('requires owner confirmation for a %s and consumes both credentials on acceptance', async (kind) => {
    const { url } = await startServer({ DISCOVERY_MODE: 'paired' });
    const owner = await registered(url, 'Owner');
    const joiner = await registered(url, 'Joiner');
    const created = await ticket(owner.client);
    expect(created.code).toMatch(/^\d{4}$/u);
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const qr = new URL(created.qrPayload);
    expect(qr.protocol).toBe('lantern:');
    expect(qr.hostname).toBe('pair');
    expect(qr.searchParams.get('token')).toBe(created.token);
    expect(qr.searchParams.get('server')).toBe('ws://localhost:8787/ws');
    const request = await pending(owner.client, joiner.client, kind === 'code' ? { code: created.code } : { token: created.token });
    expect(request.from.id).toBe(joiner.id);
    expect(request.expiresAt).toBeLessThanOrEqual(created.expiresAt);
    joiner.client.send(offer(owner.id));
    await expectError(joiner.client, 'PEER_UNAVAILABLE');
    expect(owner.client.messages.some((message) => message.type === 'pair.linked' || message.type === 'signal.offer')).toBe(false);
    owner.client.send({ version: 1, type: 'pair.respond', requestId: request.requestId, accept: true });
    expect(await owner.client.wait('pair.linked')).toMatchObject({ peer: { id: joiner.id } });
    expect(await joiner.client.wait('pair.linked')).toMatchObject({ peer: { id: owner.id } });
    expect(await owner.client.wait('device.upsert')).toMatchObject({ device: { id: joiner.id } });
    expect(await joiner.client.wait('device.upsert')).toMatchObject({ device: { id: owner.id } });
    const message = offer(owner.id);
    joiner.client.send(message);
    expect(await owner.client.wait('signal.offer')).toMatchObject({ from: joiner.id, sessionId: message.sessionId, sdp: message.sdp });
    for (const credential of [{ code: created.code }, { token: created.token }]) {
      joiner.client.send({ version: 1, type: 'pair.join', ...credential });
      await expectError(joiner.client, 'PAIR_UNAVAILABLE');
    }
    owner.client.send({ version: 1, type: 'pair.respond', requestId: request.requestId, accept: true });
    await expectError(owner.client, 'REQUEST_EXPIRED');
    joiner.client.socket.close();
    expect(await owner.client.wait('device.left')).toMatchObject({ deviceId: joiner.id });
    expect(await owner.client.wait('session.closed')).toMatchObject({ from: joiner.id, sessionId: message.sessionId });
  });

  it('rejects unrelated confirmation and owner refusal does not authorize signaling', async () => {
    const { url } = await startServer({ DISCOVERY_MODE: 'paired' });
    const owner = await registered(url, 'Owner');
    const joiner = await registered(url, 'Joiner');
    const outsider = await registered(url, 'Outsider');
    const created = await ticket(owner.client);
    const request = await pending(owner.client, joiner.client, { code: created.code });
    outsider.client.send({ version: 1, type: 'pair.respond', requestId: request.requestId, accept: true });
    await expectError(outsider.client, 'REQUEST_EXPIRED');
    owner.client.send({ version: 1, type: 'pair.respond', requestId: request.requestId, accept: false });
    await expectError(joiner.client, 'PAIR_REJECTED');
    await owner.client.wait('pair.cancelled');
    joiner.client.send(offer(owner.id));
    await expectError(joiner.client, 'PEER_UNAVAILABLE');
    joiner.client.send({ version: 1, type: 'pair.join', token: created.token });
    await expectError(joiner.client, 'PAIR_UNAVAILABLE');
    expect(owner.client.messages.some((message) => message.type === 'pair.linked')).toBe(false);
  });

  it.each(['owner', 'joiner'] as const)('pair.cancel from the %s cancels both sides and invalidates the ticket', async (side) => {
    const { url } = await startServer({ DISCOVERY_MODE: 'paired' });
    const owner = await registered(url, 'Owner');
    const joiner = await registered(url, 'Joiner');
    const created = await ticket(owner.client);
    const request = await pending(owner.client, joiner.client, { token: created.token });
    (side === 'owner' ? owner : joiner).client.send({ version: 1, type: 'pair.cancel' });
    await Promise.all([owner.client.wait('pair.cancelled'), joiner.client.wait('pair.cancelled')]);
    owner.client.send({ version: 1, type: 'pair.respond', requestId: request.requestId, accept: true });
    await expectError(owner.client, 'REQUEST_EXPIRED');
    joiner.client.send({ version: 1, type: 'pair.join', code: created.code });
    await expectError(joiner.client, 'PAIR_UNAVAILABLE');
    joiner.client.send(offer(owner.id));
    await expectError(joiner.client, 'PEER_UNAVAILABLE');
  });

  it('expires an unused ticket through sweep without waiting sixty seconds', async () => {
    const { server, url } = await startServer({ DISCOVERY_MODE: 'paired' });
    const owner = await registered(url, 'Owner');
    const joiner = await registered(url, 'Joiner');
    const created = await ticket(owner.client);
    await keepAliveAt([owner.client, joiner.client], created.expiresAt);
    server.hub.sweep(created.expiresAt);
    await owner.client.wait('pair.expired');
    for (const credential of [{ code: created.code }, { token: created.token }]) {
      joiner.client.send({ version: 1, type: 'pair.join', ...credential });
      await expectError(joiner.client, 'PAIR_UNAVAILABLE');
    }
  });

  it('expires a pending confirmation through sweep and forbids late acceptance', async () => {
    const { server, url } = await startServer({ DISCOVERY_MODE: 'paired' });
    const owner = await registered(url, 'Owner');
    const joiner = await registered(url, 'Joiner');
    const created = await ticket(owner.client);
    const request = await pending(owner.client, joiner.client, { code: created.code });
    await keepAliveAt([owner.client, joiner.client], request.expiresAt);
    server.hub.sweep(request.expiresAt);
    await Promise.all([owner.client.wait('pair.expired'), joiner.client.wait('pair.expired')]);
    owner.client.send({ version: 1, type: 'pair.respond', requestId: request.requestId, accept: true });
    await expectError(owner.client, 'REQUEST_EXPIRED');
  });

  it('allows only one pending request and cannot join its own ticket', async () => {
    const { url } = await startServer({ DISCOVERY_MODE: 'paired' });
    const owner = await registered(url, 'Owner');
    const joiner = await registered(url, 'Joiner');
    const outsider = await registered(url, 'Outsider');
    const created = await ticket(owner.client);
    owner.client.send({ version: 1, type: 'pair.join', code: created.code });
    await expectError(owner.client, 'PAIR_UNAVAILABLE');
    await pending(owner.client, joiner.client, { code: created.code });
    outsider.client.send({ version: 1, type: 'pair.join', token: created.token });
    await expectError(outsider.client, 'PAIR_PENDING');
    outsider.client.send({ version: 1, type: 'pair.respond', requestId: randomUUID(), accept: true });
    await expectError(outsider.client, 'REQUEST_EXPIRED');
  });

  it('limits invalid join attempts per address', async () => {
    const { url } = await startServer();
    const a = await registered(url, 'Alpha');
    const b = await registered(url, 'Beta');
    for (let index = 0; index < 5; index += 1) {
      a.client.send({ version: 1, type: 'pair.join', token: 'x'.repeat(43) });
      await expectError(a.client, 'PAIR_UNAVAILABLE');
    }
    b.client.send({ version: 1, type: 'pair.join', token: 'x'.repeat(43) });
    await expectError(b.client, 'RATE_LIMITED');
  });

  it('limits ticket creation per address', async () => {
    const { url } = await startServer();
    const owner = await registered(url, 'Owner');
    for (let index = 0; index < 3; index += 1) await ticket(owner.client);
    owner.client.send({ version: 1, type: 'pair.create' });
    await expectError(owner.client, 'RATE_LIMITED');
  });

  it('enforces ticket capacity and releases it on cancellation', async () => {
    const { url } = await startServer({ MAX_PENDING_PAIRS: '1' });
    const owner = await registered(url, 'Owner');
    const other = await registered(url, 'Other');
    await ticket(owner.client);
    other.client.send({ version: 1, type: 'pair.create' });
    await expectError(other.client, 'PAIR_CAPACITY');
    owner.client.send({ version: 1, type: 'pair.cancel' });
    await owner.client.wait('pair.cancelled');
    expect((await ticket(other.client)).code).toMatch(/^\d{4}$/u);
  });

  it('enforces the per-device link capacity', async () => {
    const { url } = await startServer({ DISCOVERY_MODE: 'paired', MAX_LINKS_PER_DEVICE: '1' });
    const owner = await registered(url, 'Owner');
    const joiner = await registered(url, 'Joiner');
    const outsider = await registered(url, 'Outsider');
    const created = await ticket(owner.client);
    const request = await pending(owner.client, joiner.client, { code: created.code });
    owner.client.send({ version: 1, type: 'pair.respond', requestId: request.requestId, accept: true });
    await Promise.all([owner.client.wait('pair.linked'), joiner.client.wait('pair.linked')]);
    const next = await ticket(owner.client);
    outsider.client.send({ version: 1, type: 'pair.join', token: next.token });
    await expectError(outsider.client, 'CAPACITY');
  });
});
