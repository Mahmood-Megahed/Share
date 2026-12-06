import { createHash } from 'node:crypto';
import type * as Fs from 'node:fs';
import type { EventEmitter } from 'node:events';
import type * as Fsp from 'node:fs/promises';
import { access } from 'node:fs/promises';
import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { createSignalingServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';

const probe = vi.hoisted(() => ({ handles: new Set<unknown>(), opened: 0, directories: [] as Promise<string>[] }));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof Fs>();
  function track<T extends EventEmitter>(stream: T): T {
    stream.once('open', () => { probe.handles.add(stream); probe.opened++; });
    stream.once('close', () => probe.handles.delete(stream));
    return stream;
  }
  return { ...actual, createReadStream: (...args: Parameters<typeof Fs.createReadStream>) => track(actual.createReadStream(...args)), createWriteStream: (...args: Parameters<typeof Fs.createWriteStream>) => track(actual.createWriteStream(...args)) };
});
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof Fsp>();
  return { ...actual, open: async (...args: Parameters<typeof Fsp.open>) => {
    const handle = await actual.open(...args);
    probe.handles.add(handle); probe.opened++;
    const close = handle.close.bind(handle);
    handle.close = async () => { await close(); probe.handles.delete(handle); };
    return handle;
  }, mkdtemp: (...args: Parameters<typeof Fsp.mkdtemp>) => {
    const result = actual.mkdtemp(...args);
    if (/lantern-(stream|drop)-/u.test(String(args[0]))) probe.directories.push(result as Promise<string>);
    return result;
  } };
});
const servers: ReturnType<typeof createSignalingServer>[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); vi.restoreAllMocks(); probe.directories = []; probe.handles.clear(); probe.opened = 0; });
async function fixture() {
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', DISABLE_MDNS: 'true', LOG_LEVEL: 'silent' })); servers.push(server);
  const { port } = await server.listen();
  const base = `http://127.0.0.1:${port}`;
  return { server, base, async prepare(id: string, size: number) {
    const session = `session-${id}`, transfer = `transfer-${id}`;
    const offer = await server.streams.prepare('sender', 'receiver', session, transfer, [{ fileIndex: 0, path: 'تقرير.pdf', size: String(size), mime: 'application/pdf' }]);
    server.streams.respond(session, 'receiver', transfer, [0]);
    const url = `${base}/api/lan-stream/${offer.token}?sessionId=${session}&fileIndex=0`;
    return { session, token: offer.token, upload: `${url}&peer=sender`, download: `${url}&peer=receiver` };
  } };
}
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
async function post(url: string, body: Buffer, digest: string, offset = 0) {
  const result = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-LanShare-SHA256': digest, 'Upload-Offset': String(offset) }, body });
  await result.text(); return result.status;
}
async function offset(url: string) {
  const result = await fetch(url, { method: 'HEAD' });
  return { size: Number(result.headers.get('Upload-Offset')), running: result.headers.get('Upload-In-Progress') === 'true' };
}
async function noLeaks(server: ReturnType<typeof createSignalingServer>) {
  await server.streams.settle();
  expect(server.streams.activeSessions).toBe(0);
  await expect.poll(() => probe.handles.size).toBe(0);
  for (const directory of await Promise.all(probe.directories)) await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
}

it('soaks 25 real HTTP transfers with completion, pause/resume, cancellation, bit-flip rejection and empty files without leaks', async () => {
  const { server, prepare } = await fixture();
  // Force collection before both samples so allocator timing cannot mask retained objects.
  setFlagsFromString('--expose_gc');
  const collect = runInNewContext('gc') as () => void;
  setFlagsFromString('--no-expose_gc');
  collect(); const baseline = process.memoryUsage().heapUsed;
  const counts = { complete: 0, resumed: 0, cancelled: 0, rejected: 0, empty: 0 };
  for (let index = 0; index < 25; index++) {
    const mode = index % 5;
    const bytes = Buffer.alloc(mode === 4 ? 0 : 512 * 1024, index + 1), digest = sha(bytes);
    const item = await prepare(String(index), bytes.length);
    if (mode === 1 || mode === 2) {
      const outgoing = request(item.upload, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length), 'X-LanShare-SHA256': digest } });
      outgoing.on('error', () => undefined); outgoing.write(bytes.subarray(0, 65536));
      await expect.poll(async () => (await offset(item.upload)).size).toBe(65536);
      if (mode === 2) {
        server.streams.cancel(item.session); outgoing.destroy(); counts.cancelled++;
        await noLeaks(server); continue;
      }
      server.streams.setPaused(item.session, true); outgoing.destroy();
      await expect.poll(async () => (await offset(item.upload)).running).toBe(false);
      expect(await offset(item.upload)).toEqual({ size: 65536, running: false });
      server.streams.setPaused(item.session, false);
      expect(await post(item.upload, bytes.subarray(65536), digest, 65536)).toBe(201);
      // Abort a real download after its first chunk, then retrieve exactly its suffix.
      const prefix = await new Promise<Buffer>((resolve, reject) => {
        const req = request(item.download, (res) => { res.once('data', (chunk: Buffer) => { const copy = Buffer.from(chunk); res.destroy(); resolve(copy); }); res.on('error', () => undefined); });
        req.once('error', reject); req.end();
      });
      server.streams.setPaused(item.session, true); await server.streams.settle(); server.streams.setPaused(item.session, false);
      const resumed = await fetch(item.download, { headers: { Range: `bytes=${prefix.length}-` } });
      expect(resumed.status).toBe(206); expect(resumed.headers.get('content-range')).toBe(`bytes ${prefix.length}-${bytes.length - 1}/${bytes.length}`);
      expect(sha(Buffer.concat([prefix, Buffer.from(await resumed.arrayBuffer())]))).toBe(digest); counts.resumed++;
    } else if (mode === 3) {
      const corrupted = Buffer.from(bytes); corrupted[100] = (corrupted[100] ?? 0) ^ 1;
      expect(await post(item.upload, corrupted, digest)).toBe(400);
      const rejected = await fetch(item.download); expect(rejected.status).toBe(409); await rejected.text(); counts.rejected++;
    } else {
      expect(await post(item.upload, bytes, digest)).toBe(201);
      const downloaded = await fetch(item.download); expect(downloaded.status).toBe(200);
      expect(downloaded.headers.get('content-disposition')).toContain("filename*=UTF-8''%D8%AA%D9%82%D8%B1%D9%8A%D8%B1.pdf");
      expect(sha(new Uint8Array(await downloaded.arrayBuffer()))).toBe(digest);
      if (mode === 4) counts.empty++; else counts.complete++;
    }
    server.streams.cancel(item.session); await noLeaks(server);
  }
  collect(); const heapGrowth = process.memoryUsage().heapUsed - baseline;
  expect(counts).toEqual({ complete: 5, resumed: 5, cancelled: 5, rejected: 5, empty: 5 });
  expect(probe.opened).toBeGreaterThanOrEqual(50); expect(heapGrowth).toBeLessThan(12 * 1024 * 1024);
  process.stdout.write(`25-transfer soak: ${JSON.stringify({ ...counts, activeSessions: server.streams.activeSessions, openFileHandles: probe.handles.size, leftoverFiles: 0, heapGrowthBytes: heapGrowth })}\n`);
}, 20000);

it('rejects wrong, expired, revoked and cross-session LAN tokens, unauthorized peer roles, and unsafe metadata', async () => {
  const { server, base, prepare } = await fixture();
  const first = await prepare('one', 4), second = await prepare('two', 4);
  expect(await post(first.upload, Buffer.from('data'), sha(Buffer.from('data')))).toBe(201);
  for (const [url, status] of [
    [`${base}/api/lan-stream/${'z'.repeat(32)}?sessionId=session-one&fileIndex=0&peer=receiver`, 404],
    [first.download.replace('session-one', 'session-two'), 404],
    [first.download.replace('peer=receiver', 'peer=intruder'), 403],
    [first.download.replace('peer=receiver', 'peer=sender'), 403],
    [second.download.replace(second.token, first.token), 404],
  ] as const) { const result = await fetch(url); expect(result.status).toBe(status); await result.text(); }
  for (const path of ['../secret', 'a/../../secret', 'file\r\nX-Evil: yes', 'a\\..\\secret']) {
    await expect(server.streams.prepare('sender', 'receiver', 'bad', 'bad', [{ fileIndex: 0, path, size: '0', mime: 'text/plain' }])).rejects.toThrow();
  }
  await expect(server.streams.prepare('sender', 'receiver', 'bad', 'bad', [{ fileIndex: 0, path: 'safe.txt', size: '0', mime: 'text/plain\r\nX-Evil: yes' }])).rejects.toThrow();
  server.streams.cancel(first.session); await server.streams.settle();
  const revoked = await fetch(first.download); expect(revoked.status).toBe(404); await revoked.text();
  const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now + 21 * 60 * 1000);
  const expired = await fetch(second.download); expect(expired.status).toBe(404); await expired.text();
  server.streams.cancel(second.session); await noLeaks(server);
});

it('ignores spoofed loopback forwarding headers when the connected socket is outside the LAN', async () => {
  const { server, base } = await fixture();
  // A synthetic incoming socket is necessary: loopback tests cannot bind a public source IP.
  for (const [handler, path] of [[server.streams, '/api/lan-stream/' + 'a'.repeat(32)], [server.drops, '/drop/' + 'a'.repeat(32)]] as const) {
    const incoming = { url: path, method: 'GET', socket: { remoteAddress: '203.0.113.50' }, headers: { host: new URL(base).host, 'x-forwarded-for': '127.0.0.1', forwarded: 'for=127.0.0.1' } } as unknown as IncomingMessage;
    const response = { writeHead: vi.fn(), end: vi.fn(), destroy: vi.fn() } as unknown as ServerResponse;
    expect(handler.handle(incoming, response)).toBe(true);
    await expect.poll(() => vi.mocked(response.writeHead).mock.calls[0]?.[0]).toBe(403);
  }
});
