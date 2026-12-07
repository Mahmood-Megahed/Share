import { request, type IncomingHttpHeaders } from 'node:http';
import { describe, expect, it } from 'vitest';
import { MAX_MESSAGE_BYTES } from '@lantern/protocol';
import { ORIGIN, connect, expectError, offer, registered, rejectedUpgrade, startServer } from './helpers.js';

function httpRequest(wsUrl: string, path: string, method = 'GET') {
  const url = new URL(wsUrl.replace('ws:', 'http:'));
  url.pathname = path;
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = request(url, { method, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('WebSocket transport boundaries', () => {
  it('rejects binary frames with 1003', async () => {
    const { url } = await startServer();
    const client = await connect(url);
    client.socket.send(Buffer.from('binary'));
    expect((await client.closed).code).toBe(1003);
  });

  it('rejects oversized frames with 1009', async () => {
    const { url } = await startServer();
    const client = await connect(url);
    client.socket.send('x'.repeat(MAX_MESSAGE_BYTES + 1));
    expect((await client.closed).code).toBe(1009);
  });

  it('rejects malformed UTF-8 text with 1007', async () => {
    const { url } = await startServer();
    const client = await connect(url);
    client.socket.send(Buffer.from([0xc3, 0x28]), { binary: false });
    expect((await client.closed).code).toBe(1007);
  });

  it('rejects malformed JSON and closes after three validation violations', async () => {
    const { url } = await startServer();
    const client = await connect(url);
    for (let count = 0; count < 3; count += 1) {
      client.socket.send('{');
      await expectError(client, 'INVALID_MESSAGE');
    }
    expect((await client.closed).code).toBe(1008);
  });

  it.each([
    { version: 2, type: 'heartbeat' },
    { version: 1, type: 'unknown' },
    { version: 1, type: 'heartbeat', payload: 'unrecognized' },
    { version: 1, type: 'pair.join', code: '1234', token: 'x'.repeat(43) },
    { version: 1, type: 'register', device: { name: 'Forged', type: 'phone', os: 'Test', id: 'forged' } },
  ])('rejects schema-invalid input: %j', async (message) => {
    const { url } = await startServer();
    const client = await connect(url);
    client.socket.send(JSON.stringify(message));
    await expectError(client, 'INVALID_MESSAGE');
    await client.register('Valid after rejection');
  });

  it('rejects forged sender IDs and unknown payload fields without forwarding', async () => {
    const { url } = await startServer();
    const a = await registered(url, 'Alpha');
    const b = await registered(url, 'Beta');
    const message = offer(b.id);
    a.client.socket.send(JSON.stringify({ ...message, from: b.id }));
    await expectError(a.client, 'INVALID_MESSAGE');
    a.client.socket.send(JSON.stringify({ ...message, payload: { arbitrary: 'data' } }));
    await expectError(a.client, 'INVALID_MESSAGE');
    await b.client.barrier();
    expect(b.client.messages.some((entry) => entry.type === 'signal.offer')).toBe(false);
    a.client.send(message);
    expect(await b.client.wait('signal.offer')).toMatchObject({ from: a.id });
  });

  it('enforces the per-connection message bucket', async () => {
    const { url } = await startServer();
    const { client } = await registered(url, 'Flooding client');
    for (let index = 0; index < 200; index += 1) client.send({ version: 1, type: 'heartbeat' });
    expect((await client.closed).code).toBe(1008);
    expect(client.messages.filter((message) => message.type === 'heartbeat.ack').length).toBeLessThan(200);
  });

  it.each([{}, { origin: 'https://untrusted.example' }, { origin: 'http://localhost:5173.evil.example' }])('rejects missing or unapproved Origin: %j', async (options) => {
    const { url } = await startServer();
    expect(await rejectedUpgrade(url, options)).toBe(403);
  });

  it('accepts missing Origin only when explicitly configured', async () => {
    const { url } = await startServer({ ALLOW_MISSING_ORIGIN: 'true' });
    const client = await connect(url, {}, false);
    await client.register('Native client');
  });

  it('rejects WebSocket upgrades outside /ws', async () => {
    const { url } = await startServer();
    expect(await rejectedUpgrade(url.replace('/ws', '/other'), { origin: ORIGIN })).toBe(404);
  });

  it.each([
    { MAX_CONNECTIONS: '1' },
    { MAX_CONNECTIONS_PER_IP: '1' },
  ])('enforces connection capacity %j and releases a departed slot', async (env) => {
    const { url } = await startServer(env);
    const a = await connect(url);
    expect(await rejectedUpgrade(url, { origin: ORIGIN })).toBe(503);
    a.socket.close();
    await a.closed;
    const b = await connect(url);
    await b.register('Replacement');
  });

  it('ignores forged forwarded headers from untrusted connections', async () => {
    const { url } = await startServer();
    const a = await connect(url, { headers: { 'X-Forwarded-For': '8.8.8.8' } });
    const aId = await a.register('Alpha');
    const b = await connect(url, { headers: { 'X-Forwarded-For': 'not-an-address', Forwarded: 'for=1.1.1.1', 'X-Real-IP': '1.1.1.1' } });
    await b.register('Beta');
    expect((await b.wait('presence')).devices.map((device) => device.id)).toEqual([aId]);
  });

  it('rejects missing or malformed forwarding information from a configured trusted proxy', async () => {
    const { url } = await startServer({ TRUSTED_PROXIES: '127.0.0.0/8' });
    expect(await rejectedUpgrade(url, { origin: ORIGIN })).toBe(400);
    expect(await rejectedUpgrade(url, { origin: ORIGIN, headers: { 'X-Forwarded-For': 'invalid' } })).toBe(400);
    const client = await connect(url, { headers: { 'X-Forwarded-For': '192.168.1.20' } });
    await client.register('Proxied');
  });
});

describe('HTTP endpoints and lifecycle', () => {
  it('serves health/readiness, HEAD and no-store headers without exposing hub internals', async () => {
    const { url } = await startServer();
    for (const path of ['/healthz', '/readyz']) {
      const response = await httpRequest(url, path);
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({ status: 'ok', version: 1, guestReceive: true });
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['content-type']).toContain('application/json');
    }
    const head = await httpRequest(url, '/healthz', 'HEAD');
    expect(head.status).toBe(200);
    expect(head.body).toBe('');
  });

  it('returns 404 for unknown resources and 405 with Allow for unsupported methods', async () => {
    const { url } = await startServer();
    const missing = await httpRequest(url, '/missing');
    expect(missing.status).toBe(404);
    expect(JSON.parse(missing.body)).toEqual({ error: 'not_found' });
    const method = await httpRequest(url, '/healthz', 'POST');
    expect(method.status).toBe(405);
    expect(method.headers['allow']).toBe('GET, HEAD');
    expect(JSON.parse(method.body)).toEqual({ error: 'method_not_allowed' });
  });

  it('announces graceful shutdown, closes peers with 1012 and is idempotent', async () => {
    const { server, url } = await startServer();
    const a = await registered(url, 'Alpha');
    const b = await registered(url, 'Beta');
    const closing = server.close();
    expect(server.close()).toBe(closing);
    expect(await a.client.wait('server.shutdown')).toMatchObject({ retryAfterMs: 1000 });
    await b.client.wait('server.shutdown');
    expect((await a.client.closed).code).toBe(1012);
    expect((await b.client.closed).code).toBe(1012);
    await closing;
    await server.close();
    expect(server.hub.size).toBe(0);
    expect(server.http.listening).toBe(false);
  });
});
