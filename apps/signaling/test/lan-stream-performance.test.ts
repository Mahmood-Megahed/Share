import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import type * as FsModule from 'node:fs';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import type * as FsPromisesModule from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runHttpFiles, HttpPauseController } from '@lantern/transfer-core';
import { createSourceTree } from '@lantern/transfer-core';
import { hashDiskFile } from '../src/disk-storage.js';
import { createSignalingServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { registered, ORIGIN } from './helpers.js';

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof FsModule>();
  return { ...actual, createReadStream: vi.fn(actual.createReadStream), createWriteStream: vi.fn(actual.createWriteStream) };
});
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FsPromisesModule>();
  return { ...actual, mkdtemp: vi.fn(actual.mkdtemp), readFile: vi.fn(actual.readFile) };
});

const MiB = 1024 * 1024;
const payloadSize = 32 * MiB;
const chunkSize = 256 * 1024;
const directories: string[] = [];
const servers: ReturnType<typeof createSignalingServer>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  vi.clearAllMocks();
});

async function fixture() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'lanshare-performance-'))); directories.push(directory);
  const uploads = join(directory, 'uploads'), downloads = join(directory, 'downloads');
  await Promise.all([mkdir(uploads), mkdir(downloads)]);
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', ALLOWED_ORIGINS: ORIGIN, DISABLE_MDNS: 'true', LOG_LEVEL: 'silent' }), { downloadsDirectory: () => uploads });
  servers.push(server);
  const { url } = await server.listen();
  const sender = await registered(url, 'Performance sender'), receiver = await registered(url, 'Performance receiver');
  let wsBinaryFrames = 0, wsTextFrames = 0;
  for (const { client } of [sender, receiver]) {
    client.socket.on('message', (_data, binary) => { if (binary) wsBinaryFrames++; else wsTextFrames++; });
    const send = client.socket.send.bind(client.socket);
    client.socket.send = ((data: Parameters<typeof send>[0]) => { if (typeof data !== 'string') wsBinaryFrames++; send(data); }) as typeof client.socket.send;
  }
  return { server, sender, receiver, directory, uploads, downloads, frames: () => ({ wsBinaryFrames, wsTextFrames }) };
}

async function writePayload(path: string): Promise<string> {
  const chunk = Buffer.from(Uint8Array.from({ length: chunkSize }, (_, index) => (index * 31 + 7) % 251));
  const hash = createHash('sha256');
  await pipeline(Readable.from((async function* () {
    for (let offset = 0; offset < payloadSize; offset += chunk.length) { hash.update(chunk); yield chunk; }
  })()), createWriteStream(path, { highWaterMark: chunkSize }));
  return hash.digest('hex');
}

function memoryProbe() {
  const baseline = process.memoryUsage();
  let peakRss = baseline.rss, peakHeap = baseline.heapUsed, maxQueuedBytes = 0;
  const sample = () => {
    const current = process.memoryUsage();
    peakRss = Math.max(peakRss, current.rss); peakHeap = Math.max(peakHeap, current.heapUsed);
    for (const result of vi.mocked(createReadStream).mock.results) if (result.type === 'return') maxQueuedBytes = Math.max(maxQueuedBytes, (result.value as FsModule.ReadStream).readableLength);
    for (const result of vi.mocked(createWriteStream).mock.results) if (result.type === 'return') maxQueuedBytes = Math.max(maxQueuedBytes, (result.value as FsModule.WriteStream).writableLength);
  };
  const timer = setInterval(sample, 5);
  return {
    sample,
    stop() {
      clearInterval(timer); sample();
      const final = process.memoryUsage();
      return { rssDeltaMiB: (final.rss - baseline.rss) / MiB, heapDeltaMiB: (final.heapUsed - baseline.heapUsed) / MiB, peakRssDeltaMiB: (peakRss - baseline.rss) / MiB, peakHeapDeltaMiB: (peakHeap - baseline.heapUsed) / MiB, maxQueuedBytes };
    },
  };
}

async function upload(url: string, source: string, sha256: string): Promise<unknown> {
  const outgoing = request(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payloadSize), 'X-LanShare-SHA256': sha256 } });
  const receipt = new Promise<unknown>((resolve, reject) => {
    outgoing.once('error', reject);
    outgoing.once('response', (response) => {
      let body = ''; response.setEncoding('utf8');
      response.on('data', (chunk: string) => { body += chunk; });
      response.once('error', reject);
      response.once('end', () => {
        try { expect(response.statusCode).toBe(201); resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    });
  });
  const [, result] = await Promise.all([pipeline(createReadStream(source, { highWaterMark: chunkSize }), outgoing), receipt]);
  return result;
}

async function stagingDirectories(): Promise<string[]> {
  return Promise.all(vi.mocked(mkdtemp).mock.calls.flatMap((args, index) => String(args[0]).includes('lantern-stream-') ? [vi.mocked(mkdtemp).mock.results[index]?.value as Promise<string>] : []));
}

async function expectStagingRemoved() {
  const staging = await stagingDirectories(); expect(staging.length).toBeGreaterThan(0);
  for (const path of staging) await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
}

describe('real LAN HTTP stream performance', () => {
  it('serves receiver HEAD and four bounded ranges with exact SHA-256 without consuming the session', async () => {
    const { server, directory } = await fixture();
    const source = join(directory, 'parallel.bin');
    const payload = Buffer.from(Uint8Array.from({ length: payloadSize }, (_, index) => (index * 31 + Math.floor(index / chunkSize)) % 251));
    const sha256 = createHash('sha256').update(payload).digest('hex');
    await writeFile(source, payload);
    const sessionId = randomUUID(), transferId = randomUUID();
    const offer = await server.streams.prepare('sender', 'receiver', sessionId, transferId, [{ fileIndex: 0, path: 'parallel.bin', size: String(payloadSize), mime: 'application/octet-stream' }], true);
    server.streams.respond(sessionId, 'receiver', transferId, [0]);
    await server.streams.registerDisk(offer.token, sessionId, 'sender', 0, source);
    const url = new URL(offer.urls.find((value) => new URL(value).hostname === '127.0.0.1')!);
    url.searchParams.set('sessionId', sessionId); url.searchParams.set('peer', 'receiver'); url.searchParams.set('fileIndex', '0');
    const head = await fetch(url, { method: 'HEAD' });
    expect(head.status).toBe(200); expect(head.headers.get('accept-ranges')).toBe('bytes');
    expect(head.headers.get('content-length')).toBe(String(payloadSize)); expect(head.headers.get('x-lanshare-sha256')).toBe(sha256);
    expect((await head.arrayBuffer()).byteLength).toBe(0);
    const started = performance.now();
    const parts = await Promise.all(Array.from({ length: 4 }, async (_, worker) => {
      const start = worker * 8 * MiB, end = start + 8 * MiB - 1;
      const response = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
      expect(response.status).toBe(206); expect(response.headers.get('content-range')).toBe(`bytes ${start}-${end}/${payloadSize}`);
      expect(response.headers.get('content-length')).toBe(String(8 * MiB));
      const bytes = Buffer.from(await response.arrayBuffer()); expect(bytes.length).toBe(8 * MiB); return bytes;
    }));
    const elapsedMs = performance.now() - started;
    expect(createHash('sha256').update(Buffer.concat(parts)).digest('hex')).toBe(sha256);
    const rangeStreams = vi.mocked(createReadStream).mock.results.filter((result) => result.type === 'return').map((result) => result.value as FsModule.ReadStream);
    expect(rangeStreams.slice(-4).map((stream) => stream.readableHighWaterMark)).toEqual([1048576, 1048576, 1048576, 1048576]);
    process.stdout.write(`LAN four-range benchmark (loopback): ${(payloadSize / 1_000_000 / (elapsedMs / 1000)).toFixed(2)} MB/s; ${elapsedMs.toFixed(2)} ms; exact SHA-256\n`);
    for (const range of ['bytes=8-3', `bytes=${payloadSize}-`, 'bytes=0-1,4-5', 'bytes=9007199254740992-']) {
      const invalid = await fetch(url, { headers: { Range: range } }); expect(invalid.status).toBe(416);
      expect(invalid.headers.get('content-range')).toBe(`bytes */${payloadSize}`); await invalid.text();
    }
    const tail = await fetch(url, { headers: { Range: `bytes=${payloadSize - 7}-` } });
    expect(tail.status).toBe(206); expect((await tail.arrayBuffer()).byteLength).toBe(7);
    const clipped = await fetch(url, { headers: { Range: `bytes=${payloadSize - 7}-${payloadSize + 99}` } });
    expect(clipped.status).toBe(206); expect(clipped.headers.get('content-range')).toBe(`bytes ${payloadSize - 7}-${payloadSize - 1}/${payloadSize}`);
    expect((await clipped.arrayBuffer()).byteLength).toBe(7);
    const full = await fetch(url); expect(full.status).toBe(200);
    expect(createHash('sha256').update(Buffer.from(await full.arrayBuffer())).digest('hex')).toBe(sha256);
    url.searchParams.set('sessionId', 'wrong'); expect((await fetch(url, { method: 'HEAD' })).status).toBe(404);
    url.searchParams.set('sessionId', sessionId);
    expect(server.streams.received(sessionId, 'receiver', transferId, 0, sha256)).toBe(true);
    expect(server.streams.received(sessionId, 'receiver', transferId, 0, sha256)).toBe(false);
    server.streams.cancel(sessionId); await server.streams.settle();
    expect((await fetch(url)).status).toBe(404); expect(await hashDiskFile(source)).toBe(sha256);
  });

  it('registers a desktop disk source without allocating staging or allowing uploads over its token', async () => {
    const { server, directory } = await fixture();
    const source = join(directory, 'direct.bin'); await writeFile(source, 'direct bytes');
    const sessionId = randomUUID(), transferId = randomUUID();
    vi.mocked(mkdtemp).mockClear();
    const offer = await server.streams.prepare('sender', 'receiver', sessionId, transferId, [{ fileIndex: 0, path: 'direct.bin', size: '12', mime: 'application/octet-stream' }], true);
    server.streams.respond(sessionId, 'receiver', transferId, [0]);
    vi.mocked(createReadStream).mockClear();
    const sha256 = createHash('sha256').update('direct bytes').digest('hex');
    expect(await server.streams.registerDisk(offer.token, sessionId, 'sender', 0, source, sha256)).toBe(sha256);
    expect(createReadStream).not.toHaveBeenCalled();
    const url = new URL(offer.urls.find((value) => new URL(value).hostname === '127.0.0.1')!);
    url.searchParams.set('sessionId', sessionId); url.searchParams.set('fileIndex', '0'); url.searchParams.set('peer', 'receiver');
    const response = await fetch(url); expect(response.status).toBe(200); expect(await response.text()).toBe('direct bytes');
    expect(sha256).toBe(createHash('sha256').update('direct bytes').digest('hex'));
    url.searchParams.set('peer', 'sender');
    const rejected = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'direct bytes' });
    expect(rejected.status).toBe(403); await rejected.text();
    expect(mkdtemp).not.toHaveBeenCalled(); await server.streams.close();
    expect(await readFile(source, 'utf8')).toBe('direct bytes');
  });

  it('streams 50 x 128 KiB disk files in under 2500 ms with exact hashes, four workers and no WS payloads or temp files', async () => {
    const { downloadToDisk } = await vi.importActual('../../desktop/src/downloads.ts') as { downloadToDisk(input: { operationId: string; url: string; path: string; size: string; sha256: string }, directory: string, signal: AbortSignal, progress: (bytes: number) => void): Promise<string> };
    const { server, sender, receiver, directory, uploads, downloads, frames } = await fixture();
    const records = await Promise.all(Array.from({ length: 50 }, async (_, fileIndex) => {
      const bytes = Buffer.from(Uint8Array.from({ length: 128 * 1024 }, (_, offset) => (offset * 31 + fileIndex * 17) % 251));
      const path = `image-${String(fileIndex).padStart(2, '0')}.png`, source = join(directory, path);
      await writeFile(source, bytes);
      return { fileIndex, path, source, size: String(bytes.length), mime: 'image/png', sha256: createHash('sha256').update(bytes).digest('hex') };
    }));
    const tree = createSourceTree(records.map((file) => ({ kind: 'file' as const, path: file.path, source: { id: file.source, size: BigInt(file.size), async read() { throw new Error('Use disk stream'); }, async close() {} } })));
    const sessionId = randomUUID(), transferId = randomUUID();
    sender.client.send({ version: 1, type: 'lan-stream.create', to: receiver.id, sessionId, transferId, entries: [...tree.manifest.entries], manifestHash: tree.manifest.hash });
    const offer = await receiver.client.wait('lan-stream.offer');
    receiver.client.send({ version: 1, type: 'lan-stream.respond', to: sender.id, sessionId, transferId, accept: true, acceptedFileIndices: records.map((file) => file.fileIndex) });
    expect(await sender.client.wait('lan-stream.response')).toMatchObject({ accept: true });
    const base = offer.urls.find((value) => new URL(value).hostname === '127.0.0.1');
    if (!base) throw new Error('Missing loopback endpoint');
    const sockets = new Set<unknown>(); const methods: string[] = [];
    server.http.on('request', (request) => { if (request.url?.startsWith('/api/lan-stream/')) { sockets.add(request.socket); methods.push(request.method ?? ''); } });
    let active = 0, peakActive = 0;
    const saved: Array<{ path: string; sha256: string }> = [];
    const started = performance.now();
    await runHttpFiles(records, new AbortController().signal, new HttpPauseController(), async (file, signal) => {
      peakActive = Math.max(peakActive, ++active);
      try {
        expect(await server.streams.registerDisk(offer.token, sessionId, sender.id, file.fileIndex, file.source)).toBe(file.sha256);
        const url = new URL(base); url.searchParams.set('sessionId', sessionId); url.searchParams.set('peer', receiver.id); url.searchParams.set('fileIndex', String(file.fileIndex));
        const path = await downloadToDisk({ operationId: `${transferId}:${file.fileIndex}`, url: url.href, path: file.path, size: file.size, sha256: file.sha256 }, downloads, signal, () => {});
        saved.push({ path, sha256: file.sha256 });
        receiver.client.send({ version: 1, type: 'lan-stream.received', to: sender.id, sessionId, transferId, fileIndex: file.fileIndex, sha256: file.sha256 });
      } finally { active--; }
    });
    const elapsedMs = performance.now() - started, payloadBytes = 50 * 128 * 1024;
    const throughputMBps = payloadBytes / 1_000_000 / (elapsedMs / 1000);
    process.stdout.write(`LAN small-file benchmark: ${JSON.stringify({ files: 50, payloadBytes, elapsedMs, throughputMBps, peakActive, connections: sockets.size, ...frames() })}
`);
    expect(elapsedMs).toBeLessThan(2500); expect(throughputMBps).toBeGreaterThanOrEqual(2.5); expect(peakActive).toBe(4);
    expect(methods).toHaveLength(50); expect(new Set(methods)).toEqual(new Set(['GET'])); expect(sockets.size).toBeLessThanOrEqual(4);
    expect(saved).toHaveLength(50);
    for (const file of saved) expect(await hashDiskFile(file.path)).toBe(file.sha256);
    expect((await readdir(downloads)).sort()).toEqual(records.map((file) => file.path).sort()); expect(await readdir(uploads)).toEqual([]);
    await Promise.all([sender.client.barrier(), receiver.client.barrier()]); expect(frames().wsBinaryFrames).toBe(0);
    await server.streams.close(); await expectStagingRemoved(); await tree.close();
    expect((await readdir(directory, { recursive: true })).filter((path) => /\.(part|tmp|pending)$/u.test(path))).toEqual([]);
  }, 15_000);

  it('resumes an interrupted upload without rereading its committed prefix', async () => {
    const { server } = await fixture();
    const payload = Buffer.alloc(2 * MiB, 37), sha256 = createHash('sha256').update(payload).digest('hex');
    const offer = await server.streams.prepare('sender', 'receiver', 'resume', 'resume-transfer', [{ fileIndex: 0, path: 'resume.bin', size: String(payload.length), mime: 'application/octet-stream' }]);
    server.streams.respond('resume', 'receiver', 'resume-transfer', [0]);
    const url = new URL(offer.urls.find((value) => new URL(value).hostname === '127.0.0.1')!);
    url.search = 'sessionId=resume&fileIndex=0&peer=sender';
    const outgoing = request(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) } });
    outgoing.on('error', () => undefined); outgoing.write(payload.subarray(0, MiB));
    try {
      await expect.poll(async () => (await fetch(url, { method: 'HEAD' })).headers.get('Upload-Offset')).toBe(String(MiB));
      outgoing.destroy(); await server.streams.settle();
      vi.mocked(createReadStream).mockClear();
      const resumed = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Upload-Offset': String(MiB), 'X-LanShare-SHA256': sha256 }, body: payload.subarray(MiB) });
      expect(resumed.status).toBe(201); expect(await resumed.json()).toEqual({ size: String(payload.length), sha256 });
      expect(createReadStream).not.toHaveBeenCalled();
    } finally { outgoing.destroy(); }
  });

  it('prepares a 543 MiB offer in under 100 ms without reading or hashing file contents', async () => {
    const { server } = await fixture();
    const read = vi.fn(async () => { throw new Error('Offer preparation must never read the source'); });
    vi.mocked(createReadStream).mockClear(); vi.mocked(readFile).mockClear();
    const started = performance.now();
    const tree = createSourceTree([{ kind: 'file', path: 'large.bin', source: { id: 'declared-only', size: 543n * BigInt(MiB), read, async close() {} } }]);
    const files = tree.manifest.entries.filter((entry) => entry.kind === 'file');
    const prepared = await server.streams.prepare('sender', 'receiver', randomUUID(), randomUUID(), files);
    const offerPrepMs = performance.now() - started;
    process.stdout.write(`LAN offer benchmark: ${JSON.stringify({ declaredMiB: 543, offerPrepMs, upfrontFileReads: read.mock.calls.length + vi.mocked(createReadStream).mock.calls.length + vi.mocked(readFile).mock.calls.length })}\n`);
    expect(prepared.token).toHaveLength(32); expect(prepared.urls.length).toBeGreaterThan(0);
    expect(offerPrepMs).toBeLessThan(100);
    expect(read).not.toHaveBeenCalled(); expect(createReadStream).not.toHaveBeenCalled(); expect(readFile).not.toHaveBeenCalled();
    await tree.close(); await server.streams.close(); await expectStagingRemoved();
  });

  it.each(['disk-source', 'upload-download'] as const)('sustains >= 15 MB/s for a 32 MiB %s transfer with SHA-256, bounded memory and zero WS binary frames', async (mode) => {
    const { downloadToDisk } = await vi.importActual('../../desktop/src/downloads.ts') as {
      downloadToDisk(input: { operationId: string; url: string; path: string; size: string; sha256: string }, directory: string, signal: AbortSignal, progress: (bytes: number) => void): Promise<string>;
    };
    const { server, sender, receiver, directory, uploads, downloads, frames } = await fixture();
    const source = join(directory, 'source.bin');
    const sha256 = await writePayload(source);
    const tree = createSourceTree([{ kind: 'file', path: 'payload.bin', source: { id: source, size: BigInt(payloadSize), async read() { throw new Error('Use the disk stream'); }, async close() {} } }]);
    const sessionId = randomUUID(), transferId = randomUUID();
    sender.client.send({ version: 1, type: 'lan-stream.create', to: receiver.id, sessionId, transferId, entries: [...tree.manifest.entries], manifestHash: tree.manifest.hash });
    const offer = await receiver.client.wait('lan-stream.offer');
    receiver.client.send({ version: 1, type: 'lan-stream.respond', to: sender.id, sessionId, transferId, accept: true, acceptedFileIndices: [0] });
    expect(await sender.client.wait('lan-stream.response')).toMatchObject({ accept: true });
    const base = offer.urls.find((value) => new URL(value).hostname === '127.0.0.1');
    if (!base) throw new Error('Missing loopback stream endpoint');
    const url = new URL(base); url.searchParams.set('sessionId', sessionId); url.searchParams.set('fileIndex', '0');
    vi.mocked(createReadStream).mockClear(); vi.mocked(createWriteStream).mockClear(); vi.mocked(readFile).mockClear();
    const probe = memoryProbe();
    let saved: string, elapsedMs: number;
    let memory: ReturnType<typeof probe.stop>;
    try {
      const started = performance.now();
      if (mode === 'disk-source') expect(await server.streams.registerDisk(offer.token, sessionId, sender.id, 0, source)).toBe(sha256);
      else { url.searchParams.set('peer', sender.id); expect(await upload(url.href, source, sha256)).toEqual({ size: String(payloadSize), sha256 }); }
      expect(await receiver.client.wait('lan-stream.complete')).toMatchObject({ sha256 });
      url.searchParams.set('peer', receiver.id);
      saved = await downloadToDisk({ operationId: transferId, url: url.href, path: 'payload.bin', size: String(payloadSize), sha256 }, downloads, new AbortController().signal, probe.sample);
      elapsedMs = performance.now() - started;
    } finally { memory = probe.stop(); }
    // Count one delivered payload; upload mode includes both HTTP legs, all hashing and disk publication.
    const throughputMBps = payloadSize / 1_000_000 / (elapsedMs / 1000);
    process.stdout.write(`LAN stream benchmark: ${JSON.stringify({ mode, payloadBytes: payloadSize, elapsedMs, throughputMBps, ...memory, ...frames() })}\n`);
    expect(throughputMBps).toBeGreaterThanOrEqual(15);
    // RSS includes V8/native allocator retention; bounded queues and heap independently detect payload buffering.
    expect(memory.peakRssDeltaMiB).toBeLessThan(96); expect(memory.peakHeapDeltaMiB).toBeLessThan(16);
    expect(memory.maxQueuedBytes).toBeGreaterThan(0); expect(memory.maxQueuedBytes).toBeLessThanOrEqual(2 * MiB);
    expect(readFile).not.toHaveBeenCalled();
    expect((await stat(saved)).size).toBe(payloadSize); expect(await hashDiskFile(saved)).toBe(sha256);
    expect(await readdir(downloads)).toEqual(['payload.bin']);
    expect(await readdir(uploads)).toEqual(mode === 'disk-source' ? [] : ['payload.bin']);
    if (mode === 'upload-download') { expect(await hashDiskFile(join(uploads, 'payload.bin'))).toBe(sha256); expect(server.streams.savedFile(offer.token, 0, sha256)).toBe(join(uploads, 'payload.bin')); }
    const staging = await stagingDirectories();
    for (const path of staging) expect(await readdir(path)).toEqual(['.lanshare-lease.json']);
    receiver.client.send({ version: 1, type: 'lan-stream.received', to: sender.id, sessionId, transferId, fileIndex: 0, sha256 });
    expect(await sender.client.wait('lan-stream.received')).toMatchObject({ sha256 });
    await Promise.all([sender.client.barrier(), receiver.client.barrier()]);
    expect(frames().wsTextFrames).toBeGreaterThan(0); expect(frames().wsBinaryFrames).toBe(0);
    await server.streams.close(); await expectStagingRemoved();
    expect((await stat(source)).size).toBe(payloadSize); expect(await hashDiskFile(source)).toBe(sha256);
    await tree.close();
  }, 15_000);
});
