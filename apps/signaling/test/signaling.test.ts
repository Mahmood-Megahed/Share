import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { candidate, expectError, offer, registered, sdp, startServer } from './helpers.js';

async function peers(env: NodeJS.ProcessEnv = {}) {
  const running = await startServer(env);
  const a = await registered(running.url, 'Alpha');
  const b = await registered(running.url, 'Beta');
  return { ...running, a, b };
}

describe('authorized signaling sessions', () => {
  it('forwards data-channel offer, answer, private/mDNS host ICE and end-of-candidates with server-assigned sender IDs', async () => {
    const { a, b } = await peers();
    const message = offer(b.id);
    a.client.send(message);
    expect(await b.client.wait('signal.offer')).toEqual({ version: 1, type: 'signal.offer', from: a.id, sessionId: message.sessionId, sdp: message.sdp });
    b.client.send({ version: 1, type: 'signal.answer', to: a.id, sessionId: message.sessionId, sdp: sdp('active') });
    expect(await a.client.wait('signal.answer')).toMatchObject({ from: b.id, sessionId: message.sessionId, sdp: sdp('active') });
    for (const address of ['192.168.1.20', 'fe80::1', 'device.local']) {
      const ice = { candidate: candidate(address), sdpMid: '0', sdpMLineIndex: 0 };
      a.client.send({ version: 1, type: 'signal.ice', to: b.id, sessionId: message.sessionId, candidate: ice });
      expect(await b.client.wait('signal.ice')).toMatchObject({ from: a.id, sessionId: message.sessionId, candidate: ice });
    }
    b.client.send({ version: 1, type: 'signal.ice', to: a.id, sessionId: message.sessionId, candidate: null });
    expect(await a.client.wait('signal.ice')).toMatchObject({ from: b.id, candidate: null });
  });

  it('allows only the intended recipient to answer exactly once', async () => {
    const { a, b } = await peers();
    const message = offer(b.id);
    a.client.send(message);
    await b.client.wait('signal.offer');
    a.client.send({ version: 1, type: 'signal.answer', to: b.id, sessionId: message.sessionId, sdp: sdp('active') });
    await expectError(a.client, 'SESSION_UNAVAILABLE');
    b.client.send({ version: 1, type: 'signal.answer', to: a.id, sessionId: message.sessionId, sdp: sdp('active') });
    await a.client.wait('signal.answer');
    b.client.send({ version: 1, type: 'signal.answer', to: a.id, sessionId: message.sessionId, sdp: sdp('active') });
    await expectError(b.client, 'SESSION_UNAVAILABLE');
    await a.client.barrier();
    expect(a.client.messages.filter((entry) => entry.type === 'signal.answer')).toHaveLength(1);
    expect(b.client.messages.some((entry) => entry.type === 'signal.answer')).toBe(false);
  });

  it('rejects stolen session IDs, wrong recipients and duplicate offers', async () => {
    const { url, a, b } = await peers();
    const outsider = await registered(url, 'Outsider');
    const message = offer(b.id);
    a.client.send(message);
    await b.client.wait('signal.offer');
    outsider.client.send({ version: 1, type: 'signal.answer', to: a.id, sessionId: message.sessionId, sdp: sdp('active') });
    await expectError(outsider.client, 'SESSION_UNAVAILABLE');
    outsider.client.send({ version: 1, type: 'signal.ice', to: a.id, sessionId: message.sessionId, candidate: null });
    await expectError(outsider.client, 'SESSION_UNAVAILABLE');
    outsider.client.send({ version: 1, type: 'session.close', to: a.id, sessionId: message.sessionId });
    await expectError(outsider.client, 'SESSION_UNAVAILABLE');
    a.client.send({ version: 1, type: 'session.close', to: outsider.id, sessionId: message.sessionId });
    await expectError(a.client, 'SESSION_UNAVAILABLE');
    a.client.send(offer(outsider.id, message.sessionId));
    await expectError(a.client, 'SESSION_UNAVAILABLE');
    a.client.send(offer(b.id));
    await expectError(a.client, 'SESSION_UNAVAILABLE');
    a.client.send(message);
    await expectError(a.client, 'SESSION_UNAVAILABLE');
    b.client.send({ version: 1, type: 'signal.answer', to: a.id, sessionId: message.sessionId, sdp: sdp('active') });
    await a.client.wait('signal.answer');
    await outsider.client.barrier();
    expect(outsider.client.messages.some((entry) => entry.type.startsWith('signal.') || entry.type === 'session.closed')).toBe(false);
  });

  it('closes a session, rejects subsequent ICE/answer/close and permits a fresh negotiation', async () => {
    const { a, b } = await peers();
    const message = offer(b.id);
    a.client.send(message);
    await b.client.wait('signal.offer');
    b.client.send({ version: 1, type: 'session.close', to: a.id, sessionId: message.sessionId });
    expect(await a.client.wait('session.closed')).toMatchObject({ from: b.id, sessionId: message.sessionId });
    a.client.send({ version: 1, type: 'signal.ice', to: b.id, sessionId: message.sessionId, candidate: null });
    await expectError(a.client, 'SESSION_UNAVAILABLE');
    b.client.send({ version: 1, type: 'signal.answer', to: a.id, sessionId: message.sessionId, sdp: sdp('active') });
    await expectError(b.client, 'SESSION_UNAVAILABLE');
    a.client.send({ version: 1, type: 'session.close', to: b.id, sessionId: message.sessionId });
    await expectError(a.client, 'SESSION_UNAVAILABLE');
    const next = offer(a.id);
    b.client.send(next);
    expect(await a.client.wait('signal.offer')).toMatchObject({ sessionId: next.sessionId });
  });

  it('rejects missing sessions, unknown peers and self-signaling', async () => {
    const { a, b } = await peers();
    a.client.send({ version: 1, type: 'signal.ice', to: b.id, sessionId: randomUUID(), candidate: null });
    await expectError(a.client, 'SESSION_UNAVAILABLE');
    a.client.send(offer(randomUUID()));
    await expectError(a.client, 'PEER_UNAVAILABLE');
    a.client.send(offer(a.id));
    await expectError(a.client, 'PEER_UNAVAILABLE');
  });

  it('enforces session capacity and releases it after close', async () => {
    const { url, a, b } = await peers({ MAX_SESSIONS_PER_DEVICE: '1' });
    const c = await registered(url, 'Gamma');
    const first = offer(b.id);
    a.client.send(first);
    await b.client.wait('signal.offer');
    a.client.send(offer(c.id));
    await expectError(a.client, 'SESSION_UNAVAILABLE');
    c.client.send(offer(b.id));
    await expectError(c.client, 'SESSION_UNAVAILABLE');
    a.client.send({ version: 1, type: 'session.close', to: b.id, sessionId: first.sessionId });
    await b.client.wait('session.closed');
    const next = offer(c.id);
    a.client.send(next);
    expect(await c.client.wait('signal.offer')).toMatchObject({ sessionId: next.sessionId });
  });

  it('sweeps an idle session without expiring recently heartbeating peers', async () => {
    const { server, a, b } = await peers();
    const message = offer(b.id);
    a.client.send(message);
    await b.client.wait('signal.offer');
    const at = Date.now() + 90001;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    try { await Promise.all([a.client.barrier(), b.client.barrier()]); } finally { clock.mockRestore(); }
    server.hub.sweep(at);
    expect(await a.client.wait('session.closed')).toMatchObject({ from: b.id, sessionId: message.sessionId });
    expect(await b.client.wait('session.closed')).toMatchObject({ from: a.id, sessionId: message.sessionId });
  });

  it.each([
    ['relay', candidate('192.168.1.20', 'relay')],
    ['srflx', candidate('192.168.1.20', 'srflx')],
    ['public host', candidate('8.8.8.8')],
  ])('rejects %s ICE and does not forward it', async (_name, value) => {
    const { a, b } = await peers();
    const message = offer(b.id);
    a.client.send(message);
    await b.client.wait('signal.offer');
    a.client.send({ version: 1, type: 'signal.ice', to: b.id, sessionId: message.sessionId, candidate: { candidate: value, sdpMid: '0', sdpMLineIndex: 0 } });
    await expectError(a.client, 'INVALID_SIGNAL');
    await b.client.barrier();
    expect(b.client.messages.some((entry) => entry.type === 'signal.ice')).toBe(false);
  });

  it.each([
    ['invalid SDP', (): string => 'not an SDP'],
    ['missing fingerprint', () => sdp().split('\r\n').filter((line) => !line.startsWith('a=fingerprint:')).join('\r\n')],
    ['audio m-line', () => sdp().replace('m=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'm=audio 9 UDP/TLS/RTP/SAVPF 111')],
    ['public embedded candidate', () => `${sdp()}a=${candidate('8.8.8.8')}\r\n`],
    ['relay embedded candidate', () => `${sdp()}a=${candidate('192.168.1.20', 'relay')}\r\n`],
  ] as const)('rejects %s without allocating a session', async (_name, invalidSdp) => {
    const { a, b } = await peers();
    const message = offer(b.id);
    a.client.send({ ...message, sdp: invalidSdp() });
    await expectError(a.client, 'INVALID_SIGNAL');
    await b.client.barrier();
    expect(b.client.messages.some((entry) => entry.type === 'signal.offer')).toBe(false);
    a.client.send(message);
    expect(await b.client.wait('signal.offer')).toMatchObject({ sessionId: message.sessionId });
  });

  it('rejects invalid answer SDP without consuming the recipient answer', async () => {
    const { a, b } = await peers();
    const message = offer(b.id);
    a.client.send(message);
    await b.client.wait('signal.offer');
    b.client.send({ version: 1, type: 'signal.answer', to: a.id, sessionId: message.sessionId, sdp: 'invalid' });
    await expectError(b.client, 'INVALID_SIGNAL');
    b.client.send({ version: 1, type: 'signal.answer', to: a.id, sessionId: message.sessionId, sdp: sdp('active') });
    await a.client.wait('signal.answer');
  });
});
