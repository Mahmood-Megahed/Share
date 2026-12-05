import type * as OsModule from 'node:os';
import type * as FsModule from 'node:fs';
import type * as FsPromisesModule from 'node:fs/promises';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { access, mkdtemp } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GuestDrops, MAX_DROP_BYTES, DROP_TTL_MS, privateIpv4 } from '../src/drops.js';
import { loadConfig } from '../src/config.js';
import { createSignalingServer } from '../src/server.js';

vi.mock('node:os', async (original) => ({ ...await original<typeof OsModule>(),
  networkInterfaces: () => ({ test: ['10.2.3.4', '192.168.1.2', '172.16.0.1', '8.8.8.8', '169.254.1.2', '100.64.1.1', '::1'].map(address => ({ address, family: address.includes(':') ? 'IPv6' : 'IPv4', internal: false })) }) }));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof FsModule>();
  return { ...actual, createReadStream: vi.fn(actual.createReadStream) };
});
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FsPromisesModule>();
  return { ...actual, mkdtemp: vi.fn(actual.mkdtemp) };
});
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(fn => fn()));
  vi.useRealTimers(); vi.mocked(mkdtemp).mockClear(); vi.mocked(createReadStream).mockClear();
});
async function setup(env: NodeJS.ProcessEnv = {}, maxBytes = MAX_DROP_BYTES) {
  let now = 1000;
  const config = loadConfig({ NODE_ENV: 'test', DISABLE_MDNS: 'true', LOG_LEVEL: 'silent', ...env });
  let port = 0;
  const drops = new GuestDrops(config, () => ({ address: '0.0.0.0', family: 'IPv4', port }), { now: () => now, maxBytes });
  const http = createServer((req, res) => { if (!drops.handle(req, res)) { res.writeHead(404); res.end(); } });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const bound = http.address(); if (!bound || typeof bound === 'string') throw new Error(); port = bound.port;
  const close = async () => { await drops.close(); await new Promise<void>(resolve => http.close(() => resolve())); };
  cleanup.push(close);
  const send = (path = '/api/drops', method = 'POST', body: string | Buffer = 'abcd', headers: IncomingHttpHeaders = {}) => new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer; json: { token?: string; url?: string; urls?: string[]; expiresAt?: number; downloads?: number; running?: boolean; activeDownloads?: number } }>((resolve, reject) => {
    const outgoing = Object.fromEntries(Object.entries({ Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent('hello.txt'), ...headers }).filter(([, value]) => value !== undefined));
    const req = request({ host: '127.0.0.1', port, path, method, headers: outgoing }, res => {
      const chunks: Buffer[] = []; res.on('data', chunk => chunks.push(Buffer.from(chunk))); res.on('end', () => {
        const result = Buffer.concat(chunks); let json = {}; try { json = JSON.parse(result.toString()); } catch { /* Binary. */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: result, json });
      }); res.on('error', reject);
    }); req.on('error', reject); req.end(method === 'POST' ? body : undefined);
  });
  return { drops, send, port, close, expire: () => { now += DROP_TTL_MS; } };
}
async function directories(): Promise<string[]> {
  return Promise.all(vi.mocked(mkdtemp).mock.results.filter(result => result.type === 'return').map(result => result.value as Promise<string>));
}
async function absent(paths: string[]) { for (const path of paths) await expect(access(path)).rejects.toThrow(); }

describe('LAN guest drops', () => {
  it.each(['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1'])('accepts RFC1918 %s', address => expect(privateIpv4(address)).toBe(true));
  it.each(['10.evil', '10.999.0.1', '172.15.1.1', '172.32.0.1', '127.0.0.1', '169.254.1.1', '100.64.1.1', '8.8.8.8', '::ffff:10.0.0.1'])('does not advertise %s', address => expect(privateIpv4(address)).toBe(false));
  it('streams bytes with private URLs, random 24-byte tokens, ten minute TTL, safe headers and reusable downloads', async () => {
    const { send, drops } = await setup();
    expect(drops.urls()).toHaveLength(3);
    const name = 'résumé "x"; (a)\'.txt';
    const upload = await send(undefined, undefined, 'abcd', { 'X-Filename': encodeURIComponent(name) });
    expect(upload.status).toBe(201); expect(upload.json.expiresAt).toBe(1000 + DROP_TTL_MS);
    expect(upload.json.token).toMatch(/^[A-Za-z0-9_-]{32}$/); expect(Buffer.from(String(upload.json.token), 'base64url')).toHaveLength(24);
    expect(upload.json.url).toMatch(/^http:\/\/10\.2\.3\.4:\d+\/drop\//);
    expect((await send()).json.token).not.toBe(upload.json.token);
    const path = `/drop/${upload.json.token}`;
    for (let index = 0; index < 2; index++) {
      const got = await send(path, 'GET', '', { Origin: undefined });
      expect(got.status).toBe(200); expect(got.body.toString()).toBe('abcd');
      expect(got.headers['content-type']).toBe('application/octet-stream');
      expect(got.headers['content-length']).toBe('4'); expect(got.headers['cache-control']).toBe('no-store');
      expect(got.headers['x-content-type-options']).toBe('nosniff');
      expect(got.headers['content-disposition']).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9%20_x_%3B%20%28a%29%27.txt");
      expect(got.headers['content-disposition']).toContain('filename="r_sum_ _x__ (a)\'.txt"');
    }
    await expect.poll(async () => (await send(`/api/drops/${upload.json.token}`, 'GET')).json.downloads).toBe(2);
  });
  it('consumes one-time links on completion and retains status until expiry', async () => {
    const { send } = await setup(); const upload = await send(undefined, undefined, 'abcd', { 'X-One-Time': 'true' });
    const dirs = await directories(); const token = upload.json.token;
    expect((await send(`/drop/${token}`, 'GET')).status).toBe(200);
    await expect.poll(async () => (await send(`/api/drops/${token}`, 'GET')).json.activeDownloads).toBe(0);
    expect((await send(`/api/drops/${token}`, 'GET')).json).toMatchObject({ downloads: 1, running: false, activeDownloads: 0, oneTime: true });
    expect((await send(`/drop/${token}`, 'GET')).status).toBe(404); await absent(dirs);
  });
  it('does not consume an interrupted download and excludes concurrent one-time downloads', async () => {
    const { send, port } = await setup(); const upload = await send(undefined, undefined, 'abcd', { 'X-One-Time': 'true' });
    const source = new PassThrough();
    vi.mocked(createReadStream).mockReturnValueOnce(source as unknown as ReturnType<typeof createReadStream>);
    const req = request({ host: '127.0.0.1', port, path: `/drop/${upload.json.token}` });
    req.on('error', () => undefined); req.end();
    await expect.poll(async () => (await send(`/api/drops/${upload.json.token}`, 'GET')).json.activeDownloads).toBe(1);
    expect((await send(`/drop/${upload.json.token}`, 'GET')).status).toBe(404);
    req.destroy();
    await expect.poll(async () => (await send(`/api/drops/${upload.json.token}`, 'GET')).json.activeDownloads).toBe(0);
    expect((await send(`/api/drops/${upload.json.token}`, 'GET')).json.downloads).toBe(0);
    expect(source.destroyed).toBe(true);
    expect((await send(`/drop/${upload.json.token}`, 'GET')).status).toBe(200);
  });
  it('enforces both declared and streamed byte limits, including the exact boundary', async () => {
    expect(MAX_DROP_BYTES).toBe(536870912); const { send } = await setup({}, 4);
    expect((await send(undefined, undefined, '1234')).status).toBe(201);
    expect((await send(undefined, undefined, '12345', { 'Content-Length': '5' })).status).toBe(413);
    expect((await send(undefined, undefined, '12345', { 'Transfer-Encoding': 'chunked' })).status).toBe(413);
    const dirs = await directories(); await absent(dirs.slice(1));
    expect((await send(undefined, undefined, '')).status).toBe(201);
  });
  it.each([undefined, 'null', 'https://evil.example', 'http://localhost:5173/', 'http://localhost:5173.evil.example', 'http://user@localhost:5173'])('rejects invalid API origin %s', async Origin => {
    const { send } = await setup(); expect((await send(undefined, undefined, '', { Origin })).status).toBe(403);
  });
  it.each(['../a', 'a\\b', 'a\r\nb', '', '.', '..', 'a'.repeat(4097)])('rejects unsafe filename %j', async name => {
    const { send } = await setup(); expect((await send(undefined, undefined, '', { 'X-Filename': encodeURIComponent(name) })).status).toBe(400);
  });
  it.each([['CON.txt', '_CON.txt'], ['nul', '_nul'], ['file.. ', 'file'], [`${'a'.repeat(256)}.exe`, `${'a'.repeat(196)}.exe`]])('normalizes guest-download filename %s for Windows', async (name, safe) => {
    const { send } = await setup(); const upload = await send(undefined, undefined, 'abcd', { 'X-Filename': encodeURIComponent(name) });
    expect(upload.status).toBe(201);
    const download = await send(`/drop/${upload.json.token}`, 'GET');
    expect(download.status).toBe(200); expect(download.body.toString()).toBe('abcd');
    expect(download.headers['content-disposition']).toContain(`filename=Q${safe}Q`.replaceAll('Q', String.fromCharCode(34)));
  });
  it('checks status, deletion and download origins and rejects malformed tokens/methods', async () => {
    const { send } = await setup(); const upload = await send(); const path = `/api/drops/${upload.json.token}`;
    expect((await send(path, 'GET', '', { Origin: undefined })).status).toBe(200);
    expect((await send(path, 'DELETE', '', { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await send(`/drop/${upload.json.token}`, 'GET', '', { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await send('/drop/../../file', 'GET')).status).toBe(404);
    expect((await send(path, 'POST')).status).toBe(405);
    expect((await send(`/drop/${upload.json.token}`, 'POST')).status).toBe(405);
  });
  it('rejects malformed metadata and DNS rebinding hosts', async () => {
    const { send } = await setup();
    for (const headers of [{ 'X-Filename': '%' }, { 'X-One-Time': 'yes' }, { 'Content-Type': 'text/plain' }]) expect((await send(undefined, undefined, '', headers)).status).toBe(400);
    expect((await send(undefined, undefined, '', { Host: 'evil.example' })).status).toBe(403);
    expect((await send(undefined, 'GET')).status).toBe(405);
    expect((await send(undefined, undefined, '', { Origin: 'http://localhost:5173' })).status).toBe(201);
  });
  it.each([{ DISCOVERY_MODE: 'paired' }, { PUBLIC_WS_URL: 'wss://signal.example/ws' }])('disables non-LAN deployment %j', async env => {
    const { send, drops } = await setup(env); expect(drops.urls()).toEqual([]); expect((await send()).status).toBe(403);
  });
  it('revokes and expires payloads, and cleans remaining files on shutdown', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { send, expire, close } = await setup(); const first = await send();
    expect((await send(`/api/drops/${first.json.token}`, 'DELETE')).status).toBe(200);
    expect((await send(`/drop/${first.json.token}`, 'GET')).status).toBe(404);
    await absent(await directories()); const second = await send(); expire();
    await vi.advanceTimersByTimeAsync(1000);
    await expect.poll(async () => { try { await access((await directories())[1]!); return false; } catch { return true; } }).toBe(true);
    expect((await send(`/api/drops/${second.json.token}`, 'GET')).status).toBe(404);
    await send(); await close(); await absent(await directories()); expect(vi.getTimerCount()).toBe(0);
  });
  it('cleans an interrupted upload without publishing a token', async () => {
    const { port, send } = await setup();
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/api/drops', headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/octet-stream', 'X-Filename': 'partial.txt' } });
    req.on('error', () => undefined); req.write('part');
    await expect.poll(async () => (await directories()).length).toBe(1);
    req.destroy();
    await expect.poll(async () => { try { await access((await directories())[0]!); return false; } catch { return true; } }).toBe(true);
    expect((await send('/drop/' + 'a'.repeat(32), 'GET')).status).toBe(404);
  });
  it('routes drops before generic method/static handlers and closes cleanly', async () => {
    const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent' }));
    cleanup.push(() => server.close()); const bound = await server.listen();
    const result = await fetch(`http://127.0.0.1:${bound.port}/api/drops`, { method: 'POST', headers: { Origin: `http://127.0.0.1:${bound.port}` } });
    expect(result.status).toBe(503); await result.text();
  });
});
