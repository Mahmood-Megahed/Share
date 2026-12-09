import { IncomingMessage, ServerResponse, request } from 'node:http';
import { Socket } from 'node:net';
import { expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { LanSpeedTest } from '../src/lan-speedtest.js';
import { registered, startServer } from './helpers.js';

it('streams exactly 8 MiB of zero bytes with a live per-WebSocket LAN credential', async () => {
  const { url } = await startServer({ DISABLE_MDNS: 'true' });
  const { client } = await registered(url, 'Speed test');
  const welcome = client.messages.find((message) => message.type === 'welcome');
  const credential = welcome?.type === 'welcome' ? welcome.lanSpeedTestCredential : undefined;
  expect(credential).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  const base = url.replace(/^ws/u, 'http').replace(/\/ws$/u, '');
  const headers = { Origin: base, 'X-LanShare-Credential': credential ?? '' };
  const started = performance.now();
  const response = await fetch(`${base}/api/lan-speedtest?bytes=8388608`, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-length')).toBe('8388608');
  expect(response.headers.get('cache-control')).toBe('no-store');
  const bytes = new Uint8Array(await response.arrayBuffer());
  const elapsed = performance.now() - started;
  expect(bytes.byteLength).toBe(8388608);
  expect(bytes.every((value) => value === 0)).toBe(true);
  const pingStart = performance.now();
  const ping = await fetch(`${base}/api/lan-speedtest?bytes=0`, { headers });
  expect(ping.status).toBe(200);
  expect((await ping.arrayBuffer()).byteLength).toBe(0);
  process.stdout.write(`Raw LAN endpoint benchmark (loopback): ${(bytes.byteLength / 1_000_000 / (elapsed / 1000)).toFixed(2)} MB/s; separate RTT ${(performance.now() - pingStart).toFixed(2)} ms\n`);
  const sameOrigin = await fetch(`${base}/api/lan-speedtest?bytes=262145`, { headers: { 'Sec-Fetch-Site': 'same-origin', 'X-LanShare-Credential': credential ?? '' } });
  expect(sameOrigin.status).toBe(200);
  expect((await sameOrigin.arrayBuffer()).byteLength).toBe(262145);
  client.socket.close(); await client.closed;
  expect((await fetch(`${base}/api/lan-speedtest?bytes=1`, { headers })).status).toBe(401);
});

it('allows six simultaneous credentialed probes with exact payloads', async () => {
  const { url } = await startServer({ DISABLE_MDNS: 'true' });
  const { client } = await registered(url, 'Parallel speed test');
  const welcome = client.messages.find((message) => message.type === 'welcome');
  const credential = welcome?.type === 'welcome' ? welcome.lanSpeedTestCredential ?? '' : '';
  const base = url.replace(/^ws/u, 'http').replace(/\/ws$/u, '');
  await Promise.all(Array.from({ length: 6 }, async () => {
    const response = await fetch(`${base}/api/lan-speedtest?bytes=1048577`, { headers: { Origin: 'capacitor://localhost', 'X-LanShare-Credential': credential } });
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe('capacitor://localhost');
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes.byteLength).toBe(1048577); expect(bytes.every((value) => value === 0)).toBe(true);
  }));
});

it('rejects missing or invalid credentials, untrusted Host/Origin and malformed byte counts', async () => {
  const { url } = await startServer({ DISABLE_MDNS: 'true' });
  const { client } = await registered(url, 'Authenticated');
  const welcome = client.messages.find((message) => message.type === 'welcome');
  const credential = welcome?.type === 'welcome' ? welcome.lanSpeedTestCredential ?? '' : '';
  const base = url.replace(/^ws/u, 'http').replace(/\/ws$/u, '');
  const endpoint = `${base}/api/lan-speedtest?bytes=1`;
  const headers = { Origin: base, 'X-LanShare-Credential': credential };
  expect((await fetch(endpoint, { headers: { Origin: base } })).status).toBe(401);
  expect((await fetch(endpoint, { headers: { ...headers, 'X-LanShare-Credential': 'invalid' } })).status).toBe(401);
  expect((await fetch(endpoint, { headers: { ...headers, Origin: 'https://attacker.example' } })).status).toBe(403);
  const untrustedHostStatus = await new Promise<number | undefined>((resolve, reject) => {
    // Use raw HTTP because Node fetch can override the supplied Host header.
    const req = request(endpoint, { headers: { ...headers, Host: 'attacker.example' } }, (response) => {
      response.on('error', reject);
      response.on('end', () => resolve(response.statusCode));
      response.resume();
    });
    req.on('error', reject);
    req.end();
  });
  expect(untrustedHostStatus).toBe(403);
  expect((await fetch(endpoint, { headers: { 'X-LanShare-Credential': credential } })).status).toBe(403);
  for (const bytes of ['-1', '67108865', '1.5', '']) {
    expect((await fetch(`${base}/api/lan-speedtest?bytes=${bytes}`, { headers })).status).toBe(400);
  }
});

it.each(['https://localhost', 'http://localhost', 'capacitor://localhost'])('allows credentialed Capacitor %s requests and preflight', async (origin) => {
  const { url } = await startServer({ DISABLE_MDNS: 'true' });
  const { client } = await registered(url, 'Android speed test');
  const welcome = client.messages.find((message) => message.type === 'welcome');
  const credential = welcome?.type === 'welcome' ? welcome.lanSpeedTestCredential ?? '' : '';
  const endpoint = `${url.replace(/^ws/u, 'http').replace(/\/ws$/u, '')}/api/lan-speedtest?bytes=262145`;
  const preflight = await fetch(endpoint, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-lanshare-credential' } });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);
  expect(preflight.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('x-lanshare-credential');
  const response = await fetch(endpoint, { headers: { Origin: origin, 'X-LanShare-Credential': credential } });
  expect(response.status).toBe(200);
  expect(response.headers.get('access-control-allow-origin')).toBe(origin);
  expect((await response.arrayBuffer()).byteLength).toBe(262145);
  const unauthorized = await fetch(endpoint, { headers: { Origin: origin } });
  expect(unauthorized.status).toBe(401);
  expect(unauthorized.headers.get('access-control-allow-origin')).toBe(origin);
  client.socket.close(); await client.closed;
  expect((await fetch(endpoint, { headers: { Origin: origin, 'X-LanShare-Credential': credential } })).status).toBe(401);
});

it.each(['https://localhost.attacker.example', 'capacitor://localhost.attacker.example', 'capacitor://localhost:8787', 'null'])('denies lookalike WebView origin %s without CORS headers', async (origin) => {
  const { url } = await startServer({ DISABLE_MDNS: 'true' });
  const response = await fetch(`${url.replace(/^ws/u, 'http').replace(/\/ws$/u, '')}/api/lan-speedtest?bytes=1`, { method: 'OPTIONS', headers: { Origin: origin } });
  expect(response.status).toBe(403);
  expect(response.headers.get('access-control-allow-origin')).toBeNull();
});

it.each(['https://localhost', 'capacitor://localhost'])('returns a CORS-readable credential failure for %s', async (origin) => {
  const { url } = await startServer({ DISABLE_MDNS: 'true' });
  const endpoint = `${url.replace(/^ws/u, 'http').replace(/\/ws$/u, '')}/api/lan-speedtest?bytes=1`;
  const response = await fetch(endpoint, { headers: { Origin: origin, 'X-LanShare-Credential': 'expired' } });
  expect(response.status).toBe(401); expect(response.headers.get('access-control-allow-origin')).toBe(origin);
  expect(await response.json()).toEqual({ error: 'credential_expired' });
  const rejected = await fetch(endpoint, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' } });
  expect(rejected.status).toBe(403);
});

it.each(['203.0.113.10', '8.8.8.8', '::ffff:203.0.113.10'])('rejects non-LAN remote %s before checking credentials', (address) => {
  const socket = new Socket();
  Object.defineProperty(socket, 'remoteAddress', { value: address });
  const request = new IncomingMessage(socket);
  request.url = '/api/lan-speedtest?bytes=8388608'; request.method = 'GET';
  request.headers = { host: '127.0.0.1:8787', origin: 'capacitor://localhost', 'x-lanshare-credential': 'valid' };
  const response = new ServerResponse(request);
  let credentialChecks = 0;
  const handler = new LanSpeedTest(loadConfig({}), () => ({ address: '127.0.0.1', family: 'IPv4', port: 8787 }), () => { credentialChecks++; return true; });
  expect(handler.handle(request, response)).toBe(true);
  expect(response.statusCode).toBe(403);
  expect(credentialChecks).toBe(0);
  response.destroy(); socket.destroy();
});
