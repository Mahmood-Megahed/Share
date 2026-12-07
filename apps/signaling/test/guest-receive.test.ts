import type * as Os from 'node:os';
import type * as Fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createSignalingServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';

vi.mock('node:os', async (original) => ({ ...await original<typeof Os>(), networkInterfaces: () => ({ wifi: [{ address: '192.168.1.20', family: 'IPv4', internal: false }] }) }));
vi.mock('node:fs/promises', async (original) => { const actual = await original<typeof Fs>(); return { ...actual, statfs: vi.fn(actual.statfs) }; });
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((fn) => fn())); vi.mocked(statfs).mockReset(); });
async function setup(policy: 'auto-rename' | 'skip-identical' = 'auto-rename') {
  vi.mocked(statfs).mockImplementation((await vi.importActual<typeof Fs>('node:fs/promises')).statfs);
  const root = await mkdtemp(join(tmpdir(), 'guest-receive-test-'));
  const directory = join(root, 'Downloads', 'LanShare');
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '0.0.0.0', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' }), { downloadsDirectory: () => directory, duplicatePolicy: () => policy });
  const { port } = await server.listen(); const base = `http://127.0.0.1:${port}`;
  cleanup.push(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const send = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => fetch(base + path, { method, headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
  const create = async (ttlMs?: number) => {
    const result = await send('/api/guest-receive', 'POST', { language: 'ar', ...(ttlMs ? { ttlMs } : {}) });
    expect(result.status).toBe(201);
    return await result.json() as { token: string; ownerSecret: string; url: string; expiresAt: number };
  };
  const offer = async (token: string, files = [{ name: 'تقرير عربي.txt', size: 4 }]) => {
    const result = await send(`/api/guest-receive/${token}/offer`, 'POST', { files, senderLabel: 'Safari iPhone' }); expect(result.status).toBe(201);
    return await result.json() as { offerId: string; uploadSecret: string; state: string };
  };
  return { server, root, directory, port, base, send, create, offer };
}
it('advertises capability and streams an approved Arabic batch to disk without WebSocket binary frames', async () => {
  const { directory, send, create, offer, port } = await setup();
  let binaryFrames = 0;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: 'http://localhost:5173' });
  socket.on('message', (_data, binary) => { if (binary) binaryFrames++; });
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  socket.send(JSON.stringify({ version: 1, type: 'register', device: { name: 'Host observer', type: 'desktop', os: 'Test' } }));
  cleanup.push(async () => { socket.terminate(); });
  expect(await (await send('/healthz')).json()).toMatchObject({ guestReceive: true });
  const session = await create(); const path = `/api/guest-receive/${session.token}`;
  expect(session.url).toMatch(/^http:\/\/192\.168\.1\.20:\d+\/guest-receive\//u);
  expect(session.ownerSecret).not.toBe(session.token); expect(session.expiresAt - Date.now()).toBeGreaterThan(590_000);
  const page = await send(`/guest-receive/${session.token}`); const html = await page.text();
  expect(page.status).toBe(200); expect(html).toContain('lang="ar"'); expect(html).not.toMatch(/https?:\/\//u); expect(html).not.toContain(session.ownerSecret);
  const files = ['تقرير عربي.txt', 'a.txt', 'b.txt', 'c.txt', 'd.txt'].map((name) => ({ name, size: 4 }));
  const pending = await offer(session.token, files); expect(pending.state).toBe('pending');
  const uploadHeaders = { 'Content-Type': 'application/octet-stream', 'X-LanShare-Offer': pending.uploadSecret };
  expect((await send(`${path}/offers/${pending.offerId}/files/0`, 'PUT', 'abcd', uploadHeaders)).status).toBe(403);
  expect(await readdir(directory).catch(() => [])).toEqual([]);
  const owner = { 'X-LanShare-Owner': session.ownerSecret };
  expect((await send(`${path}/offers/${pending.offerId}/decision`, 'POST', { accept: true }, owner)).status).toBe(200);
  for (let index = 0; index < files.length; index++) {
    const uploaded = await send(`${path}/offers/${pending.offerId}/files/${index}`, 'PUT', 'abcd', uploadHeaders);
    expect(uploaded.status).toBe(201); expect(await uploaded.json()).toMatchObject({ sha256: '88d4266fd4e6338d13b845fcf289579d209c897823b9217da3e161936f031589' });
  }
  const status = await (await send(`${path}/status`, 'GET', undefined, owner)).json() as { offers: unknown[] };
  expect(status.offers[0]).toMatchObject({ state: 'completed', receivedBytes: 20 });
  const folders = await readdir(directory); expect(folders).toHaveLength(1); expect(folders[0]).toMatch(/^LanShare-/u);
  const published = await readdir(join(directory, folders[0]!)); expect(published.sort()).toEqual(files.map((file) => file.name).sort());
  for (const name of published) expect(createHash('sha256').update(await readFile(join(directory, folders[0]!, name))).digest('hex')).toBe('88d4266fd4e6338d13b845fcf289579d209c897823b9217da3e161936f031589');
  expect(binaryFrames).toBe(0);
  const publicStatus = await (await send(`${path}/offers/${pending.offerId}`, 'GET', undefined, { 'X-LanShare-Offer': pending.uploadSecret })).json();
  expect(JSON.stringify(publicStatus)).not.toContain(directory); expect(JSON.stringify(publicStatus)).not.toContain(session.ownerSecret);
});
it('isolates owner and guest secrets, declines and revokes sessions', async () => {
  const { send, create, offer } = await setup(); const first = await create(), second = await create(); const path = `/api/guest-receive/${first.token}`;
  const pending = await offer(first.token);
  for (const secret of ['', 'wrong', second.ownerSecret]) {
    const headers = { 'X-LanShare-Owner': secret };
    expect((await send(`${path}/status`, 'GET', undefined, headers)).status).toBe(403);
    expect((await send(path, 'DELETE', undefined, headers)).status).toBe(403);
    expect((await send(`${path}/offers/${pending.offerId}/decision`, 'POST', { accept: true }, headers)).status).toBe(403);
  }
  const headers = { 'X-LanShare-Owner': first.ownerSecret };
  expect((await send(`${path}/offers/${pending.offerId}`, 'GET')).status).toBe(403);
  expect((await send(`${path}/offers/${pending.offerId}/decision`, 'POST', { accept: false }, headers)).status).toBe(200);
  expect((await send(`${path}/offers/${pending.offerId}/files/0`, 'PUT', 'abcd', { 'Content-Type': 'application/octet-stream', 'X-LanShare-Offer': pending.uploadSecret })).status).toBe(403);
  expect((await send(path, 'DELETE', undefined, headers)).status).toBe(200);
  expect((await send(`/guest-receive/${first.token}`)).status).toBe(404);
  expect((await send(`${path}/offer`, 'POST', { files: [{ name: 'a', size: 0 }] })).status).toBe(404);
});
it.each(['../escape', 'a/b', 'a\\b', 'CON.txt', 'nul', 'file.. ', '.', ''])('rejects unsafe manifest name %j before disk writes', async (name) => {
  const { root, send, create } = await setup(); const session = await create();
  expect((await send(`/api/guest-receive/${session.token}/offer`, 'POST', { files: [{ name, size: 1 }] })).status).toBe(400);
  expect(await readdir(root)).toEqual([]);
});
it('requires total bytes plus 50 MiB free and preserves pending state after failed approval', async () => {
  const { send, create, offer, root } = await setup(); const session = await create(); const pending = await offer(session.token);
  vi.mocked(statfs).mockResolvedValue({ bavail: 52_428_803n, bsize: 1n } as Awaited<ReturnType<typeof statfs>>);
  const path = `/api/guest-receive/${session.token}`; const headers = { 'X-LanShare-Owner': session.ownerSecret };
  expect((await send(`${path}/offers/${pending.offerId}/decision`, 'POST', { accept: true }, headers)).status).toBe(507);
  expect(await readdir(root)).toEqual([]);
  const status = await (await send(`${path}/status`, 'GET', undefined, headers)).json() as { offers: unknown[] };
  expect(status.offers[0]).toMatchObject({ state: 'pending', insufficientStorage: true });
});
it('rejects expired sessions without waiting for the sweep timer', async () => {
  const { send, create } = await setup(); const session = await create(1000); const realNow = Date.now;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 2000);
  try { expect((await send(`/guest-receive/${session.token}`)).status).toBe(404); } finally { clock.mockRestore(); }
});
it('removes oversized, truncated and aborted partial files and cancels in-flight uploads on revoke', async () => {
  const { send, create, offer, directory, base, port } = await setup();
  for (const action of ['oversized', 'short', 'abort', 'revoke']) {
    const session = await create(); const pending = await offer(session.token); const path = `/api/guest-receive/${session.token}`;
    const owner = { 'X-LanShare-Owner': session.ownerSecret };
    await send(`${path}/offers/${pending.offerId}/decision`, 'POST', { accept: true }, owner);
    const headers = { Origin: base, 'Content-Type': 'application/octet-stream', 'X-LanShare-Offer': pending.uploadSecret };
    if (action === 'oversized' || action === 'short') {
      const result = await send(`${path}/offers/${pending.offerId}/files/0`, 'PUT', action === 'short' ? 'a' : 'abcde', headers);
      expect([400, 413]).toContain(result.status); await result.text();
    } else {
      const upload = request({ host: '127.0.0.1', port, method: 'PUT', path: `${path}/offers/${pending.offerId}/files/0`, headers: { ...headers, 'Transfer-Encoding': 'chunked' } }); upload.on('error', () => {}); upload.write('ab');
      await expect.poll(async () => (await readdir(directory)).some((name) => name.endsWith('.part'))).toBe(true);
      if (action === 'abort') upload.destroy();
      else { expect((await send(path, 'DELETE', undefined, owner)).status).toBe(200); upload.destroy(); }
    }
    await expect.poll(async () => readdir(directory).catch(() => [])).toEqual([]);
  }
});
it('ignores spoofed forwarding headers from a non-LAN socket and rejects hostile origins and hosts', async () => {
  const { server, send, create, port } = await setup(); const session = await create();
  expect((await send('/api/guest-receive', 'POST', {}, { Origin: 'http://evil.example' })).status).toBe(403);
  const hostileHost = await new Promise<number>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: `/guest-receive/${session.token}`, headers: { Host: 'evil.example' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); }); req.on('error', reject); req.end();
  });
  expect(hostileHost).toBe(403);
  server.http.prependListener('request', (req) => { Object.defineProperty(req.socket, 'remoteAddress', { value: '203.0.113.7', configurable: true }); });
  expect((await send('/api/guest-receive', 'POST', {}, { 'X-Forwarded-For': '127.0.0.1' })).status).toBe(403);
});
it.each(['auto-rename', 'skip-identical'] as const)('reuses the configured duplicate policy %s for single file receives', async (policy) => {
  const { create, offer, send, directory } = await setup(policy);
  const session = await create(); const path = `/api/guest-receive/${session.token}`;
  for (let i = 0; i < 2; i++) {
    const pending = await offer(session.token);
    await send(`${path}/offers/${pending.offerId}/decision`, 'POST', { accept: true }, { 'X-LanShare-Owner': session.ownerSecret });
    expect((await send(`${path}/offers/${pending.offerId}/files/0`, 'PUT', 'abcd', { 'Content-Type': 'application/octet-stream', 'X-LanShare-Offer': pending.uploadSecret })).status).toBe(201);
  }
  expect((await readdir(directory)).sort()).toEqual(policy === 'auto-rename' ? ['تقرير عربي (1).txt', 'تقرير عربي.txt'] : ['تقرير عربي.txt']);
});
it('reserves approved bytes across simultaneous approvals instead of overcommitting disk', async () => {
  const { create, offer, send } = await setup();
  const session = await create(); const first = await offer(session.token), second = await offer(session.token);
  let reads = 0; let release: () => void = () => {};
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  vi.mocked(statfs).mockImplementation(async () => { if (++reads === 2) release(); await barrier; return { bavail: 52_428_804n, bsize: 1n } as Awaited<ReturnType<typeof statfs>>; });
  const results = await Promise.all([first, second].map((item) => send(`/api/guest-receive/${session.token}/offers/${item.offerId}/decision`, 'POST', { accept: true }, { 'X-LanShare-Owner': session.ownerSecret })));
  expect(results.map((result) => result.status).sort()).toEqual([200, 507]);
});
it('prevents a LAN guest creating an owner session to approve unsolicited writes', async () => {
  const { server, create, offer, send } = await setup(); const session = await create();
  server.http.prependListener('request', (req) => { Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.1.77', configurable: true }); });
  expect((await send('/api/guest-receive', 'POST', { language: 'en' })).status).toBe(403);
  expect((await offer(session.token)).state).toBe('pending');
});
it('keeps legitimate session polling available beyond one minute of host and guest polls', async () => {
  const { create, offer, send } = await setup(); const session = await create(); const pending = await offer(session.token);
  for (let index = 0; index < 125; index++) {
    const result = await send(`/api/guest-receive/${session.token}/offers/${pending.offerId}`, 'GET', undefined, { 'X-LanShare-Offer': pending.uploadSecret });
    expect(result.status).toBe(200); await result.text();
  }
});
