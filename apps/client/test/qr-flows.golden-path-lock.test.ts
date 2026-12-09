import type * as Os from 'node:os';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createSignalingServer } from '../../signaling/src/server';
import { loadConfig } from '../../signaling/src/config';
import { connect } from '../../signaling/test/helpers';
import { desktopSourceTree } from '../src/desktop-sources';
import { createGuestDrop } from '../src/guest-drop';
import type { DesktopBridge } from '../src/desktop-bridge';

vi.mock('node:os', async (original) => ({ ...await original<typeof Os>(), networkInterfaces: () => ({ wifi: [{ address: '192.168.1.20', family: 'IPv4', internal: false }] }) }));
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((close) => close())); vi.unstubAllGlobals(); });
it('Golden Path Lock: shares a desktop disk source through the actual client API and HTTP download handler', async () => {
  const { port } = await setup(); const base = `http://127.0.0.1:${port}`;
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => nativeFetch(input, { ...init, headers: { ...init?.headers, Origin: base } }));
  const tree = desktopSourceTree([{ id: 'disk-source', name: 'disk.txt', size: '4', mime: 'text/plain' }], { readSource: async () => ({ data: 'YWJjZA==' }), releaseSource: async () => {} } as unknown as DesktopBridge);
  try {
    const session = await createGuestDrop(tree, false, `ws://127.0.0.1:${port}/ws`);
    expect(await (await nativeFetch(`${base}${new URL(session.urls[0]!).pathname}`)).text()).toBe('abcd');
    expect(await session.status()).toMatchObject({ downloads: 1, running: true });
    await session.stop();
    expect((await nativeFetch(`${base}/drop/${session.token}`)).status).toBe(404);
  } finally { await tree.close(); }
});
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'lanshare-qr-lock-'));
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '::', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true', ALLOWED_ORIGINS: 'http://localhost:5173,http://127.0.0.1:8787' }), { downloadsDirectory: () => directory });
  const { port } = await server.listen();
  cleanup.push(async () => { await server.close(); await rm(directory, { recursive: true, force: true }); });
  return { server, directory, port };
}
it.each(['127.0.0.1', '[::1]'])('Golden Path Lock: host %s creates, approves, uploads and revokes Guest Receive over real HTTP', async (host) => {
  const { server, directory, port } = await setup(); const base = `http://${host}:${port}`;
  let remote = '';
  server.http.prependListener('request', (req) => { remote = req.socket.remoteAddress ?? ''; });
  const send = (path: string, method = 'GET', body?: string, headers: Record<string, string> = {}) => fetch(base + path, { method, headers: { Origin: 'http://127.0.0.1:8787', 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body }) });
  const preflight = await send('/api/guest-receive', 'OPTIONS'); expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:8787');
  const created = await send('/api/guest-receive', 'POST', '{"language":"en"}'); expect(created.status).toBe(201);
  expect(remote).toBe(host === '127.0.0.1' ? '::ffff:127.0.0.1' : '::1');
  const session = await created.json() as { token: string; ownerSecret: string; url: string };
  const path = `/api/guest-receive/${session.token}`;
  const page = await fetch(`${base}/guest-receive/${session.token}`); expect(page.status).toBe(200);
  expect(await page.text()).toContain('type="file"');
  const offered = await send(`${path}/offer`, 'POST', '{"files":[{"name":"phone.txt","size":4}],"senderLabel":"Phone"}'); expect(offered.status).toBe(201);
  const offer = await offered.json() as { offerId: string; uploadSecret: string };
  const filePath = `${path}/offers/${offer.offerId}/files/0`;
  const guest = { 'Content-Type': 'application/octet-stream', 'X-LanShare-Offer': offer.uploadSecret };
  expect((await send(filePath, 'PUT', 'abcd', guest)).status).toBe(403);
  expect((await send(`${path}/offers/${offer.offerId}/decision`, 'POST', '{"accept":true}', { 'X-LanShare-Owner': session.ownerSecret })).status).toBe(200);
  const uploaded = await send(filePath, 'PUT', 'abcd', guest); expect(uploaded.status).toBe(201);
  expect(await uploaded.json()).toMatchObject({ sha256: '88d4266fd4e6338d13b845fcf289579d209c897823b9217da3e161936f031589' });
  expect(await readFile(join(directory, 'phone.txt'), 'utf8')).toBe('abcd');
  expect((await send(path, 'DELETE', undefined, { 'X-LanShare-Owner': session.ownerSecret })).status).toBe(200);
  expect((await fetch(`${base}/guest-receive/${session.token}`)).status).toBe(404);
});
it('Golden Path Lock: Guest Drop supports renderer preflight, download, owner polling and revocation over mapped loopback', async () => {
  const { port } = await setup(); const base = `http://127.0.0.1:${port}`, origin = 'http://127.0.0.1:8787';
  const preflight = await fetch(`${base}/api/drops`, { method: 'OPTIONS', headers: { Origin: origin, 'Sec-Fetch-Site': 'cross-site', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,x-filename' } });
  expect(preflight.status).toBe(204); expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);
  const created = await fetch(`${base}/api/drops`, { method: 'POST', headers: { Origin: origin, 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/octet-stream', 'X-Filename': 'phone.txt' }, body: 'hello phone' });
  expect(created.status).toBe(201); expect(created.headers.get('access-control-allow-origin')).toBe(origin);
  const drop = await created.json() as { token: string; ownerToken: string; urls: string[] };
  const downloaded = await fetch(`${base}${new URL(drop.urls[0]!).pathname}`); expect(downloaded.status).toBe(200); expect(await downloaded.text()).toBe('hello phone');
  const path = `${base}/api/drops/${drop.token}`, headers = { Origin: origin, 'X-LanShare-Owner': drop.ownerToken };
  expect(await (await fetch(path, { headers })).json()).toMatchObject({ downloads: 1, running: true });
  expect((await fetch(path, { method: 'DELETE', headers })).status).toBe(200);
  expect((await fetch(`${base}/drop/${drop.token}`)).status).toBe(404);
  expect((await fetch(`${base}/api/drops`, { method: 'OPTIONS', headers: { Origin: 'http://evil.example' } })).status).toBe(403);
});
it('Golden Path Lock: same-origin LAN health advertises receive and pairs a session over real WebSockets', async () => {
  const { port } = await setup(); const base = `http://127.0.0.1:${port}`;
  const health = await fetch(`${base}/healthz`, { headers: { Origin: base } });
  expect(health.headers.get('access-control-allow-origin')).toBe(base);
  expect(await health.json()).toMatchObject({ guestReceive: true });
  const owner = await connect(`ws://127.0.0.1:${port}/ws`, { origin: base });
  const guest = await connect(`ws://[::1]:${port}/ws`, { origin: `http://[::1]:${port}` });
  const ownerId = await owner.register('Desktop'); const guestId = await guest.register('Phone');
  owner.send({ version: 1, type: 'pair.create' }); const ticket = await owner.wait('pair.created');
  guest.send({ version: 1, type: 'pair.join', token: ticket.token }); const pending = await owner.wait('pair.request');
  owner.send({ version: 1, type: 'pair.respond', requestId: pending.requestId, accept: true });
  expect(await owner.wait('pair.linked')).toMatchObject({ peer: { id: guestId } });
  expect(await guest.wait('pair.linked')).toMatchObject({ peer: { id: ownerId } });
});
