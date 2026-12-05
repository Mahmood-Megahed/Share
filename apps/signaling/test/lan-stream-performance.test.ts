import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import type * as FsModule from 'node:fs';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import type * as FsPromisesModule from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
